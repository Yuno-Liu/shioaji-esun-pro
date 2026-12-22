// src/lib/esun/stream.ts — esun-bridge 回報串流（/esun/stream/orders）的生命週期
//
// - 與行情串流同一個擁有者：只有持有行情 SSE 的視窗連線玉山 SSE，事件經同一條
//   BroadcastChannel 分送其他視窗（一個來源只佔一條長連線）。
// - 斷線交給 EventSource 原生重連，才會帶 Last-Event-ID 讓 bridge 補送；連線被關閉
//   （HTTP 錯誤）時才自行以退避重建（以 ?last_event_id= 帶上最後收到的 id）。超過 80 秒沒有
//   任何事件或心跳視為停滯並重連；頁面回到前景時門檻縮為 30 秒（手機從背景恢復時，死掉的連線
//   不必等看門狗）。
// - `order`／`deal` 轉成上游回報管線格式後送進 stream.ts 的回報處理；`session` 更新
//   esunTradeService 的環境快照；`resync`（漏收超過補送範圍）交給 trading-state 以快取重建。

import { isStreamOwner, onStreamEvent, publishStreamEvent, subscribeStreamOwner } from '../stream';
import { getCachedContract } from '../contracts-cache';
import type { Account } from '../types/portfolio';
import { bridgeBase, esunTradeService } from './service';
import { toEsunReportWire, type EsunKnownOrder } from './report-adapter';
import type { EsunSessionInfo } from './types';

export type EsunStreamStatus = 'idle' | 'connecting' | 'live' | 'down';
export type EsunStreamSignal =
    | { kind: 'down'; message: string }
    | { kind: 'reconnected' }
    /** bridge 的 resync：cacheRefreshed 表示 bridge 是否已重讀委託快取（ws_reconnected、failed_ack_refreshed、
     *  failed_ack_refresh_failed 會帶）。wsOpen（ws_reconnected 才帶）：true＝bridge 與券商的 WebSocket 已重新連上；
     *  false＝還連不上，bridge 只是定期以查詢補齊委託；較舊的 bridge 不帶 */
    | { kind: 'resync'; reason?: string; cacheRefreshed?: boolean; wsOpen?: boolean }
    /** 收到但無法轉換的回報（欄位不足、環境未知）：不能投影，需要對帳。authoritativeOnly（興櫃回報缺
     *  股數欄位、單位未知；bridge 快取也沒套用）表示快取重建不能解除，只有權威讀取能對帳 */
    | { kind: 'untrackable'; deal: boolean; authoritativeOnly?: { orderId: string } }
    /** 失敗回報推不出操作別（新單或刪改單被拒都有可能）：本地委託不變，需要權威讀取 */
    | { kind: 'unresolved-failure'; orderId: string; opCode: string }
    /** bridge 標示已含在委託快照內的成交（以彙總 seq 投影）：持倉的即時估算可能少計或重複，需要對帳 */
    | { kind: 'covered-deal'; orderId: string };

const STATUS_EVENT = 'esun_status';
const SESSION_EVENT = 'esun_session';
const RESYNC_EVENT = 'esun_resync';
const UNTRACKABLE_EVENT = 'esun_untrackable';
const UNRESOLVED_FAILURE_EVENT = 'esun_unresolved_failure';
const COVERED_DEAL_EVENT = 'esun_covered_deal';
/** bridge 每 25 秒送心跳；超過兩個週期加寬限沒有任何訊息就視為停滯 */
export const ESUN_STREAM_STALE_MS = 80_000;
/** 頁面回到前景時的停滯門檻：超過一個心跳週期加寬限沒有任何訊息就立即重連 */
export const ESUN_STREAM_RESUME_STALE_MS = 30_000;
const RETRY_MAX_MS = 30_000;

let started = false;
let es: EventSource | null = null;
let status: EsunStreamStatus = 'idle';
let everLive = false;
/** 最後收到的 SSE id（<boot_id>-<seq>）：重建 EventSource 時帶上，bridge 才會重播或送 resync */
let lastEventId = '';
let lastActivity = 0;
let retryDelay = 1_000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let lastConnectAt = 0;
let watchdog: ReturnType<typeof setInterval> | null = null;
const stops: (() => void)[] = [];
const signalListeners = new Set<(signal: EsunStreamSignal) => void>();
let tradingModule: typeof import('../trading-state') | null = null;

/** 這個視窗看到的玉山串流狀態（擁有者為實際連線，其他視窗為擁有者廣播的狀態） */
export function getEsunStreamStatus(): EsunStreamStatus {
    return status;
}

/** 已啟動玉山回報串流（等同「已訂閱」） */
export function isEsunStreamStarted(): boolean {
    return started;
}

export function onEsunStreamSignal(listener: (signal: EsunStreamSignal) => void): () => void {
    signalListeners.add(listener);
    return () => { signalListeners.delete(listener); };
}

function signal(value: EsunStreamSignal) {
    for (const listener of signalListeners) {
        try { listener(value); } catch { /* a display hook cannot break the stream */ }
    }
}

/** 套用（自己或擁有者廣播的）狀態，並在 live ↔ 非 live 轉換時通知 trading-state */
function applyStatus(next: EsunStreamStatus) {
    const prev = status;
    if (prev === next) return;
    status = next;
    if (next === 'live') {
        if (everLive && prev !== 'live') signal({ kind: 'reconnected' });
        everLive = true;
    } else if (prev === 'live') {
        signal({ kind: 'down', message: '玉山回報串流中斷，期間可能漏收委託／成交回報；重新連線後請確認' });
    }
}

function publishStatus(next: EsunStreamStatus) {
    publishStreamEvent(STATUS_EVENT, JSON.stringify({ status: next }));
}

function activity() {
    lastActivity = Date.now();
}

function knownOrder(orderId: string, account: Account, by: 'id' | 'ordno' = 'id'): EsunKnownOrder | undefined {
    const row = tradingModule?.getTradingState().trades.find(t => (by === 'ordno' ? t.order.ordno : t.order.id) === orderId
        && t.account && t.account.broker_id === account.broker_id && t.account.account_id === account.account_id);
    return row ? {
        id: row.order.id,
        quantity: row.order.quantity,
        dealQuantity: row.status.deal_quantity,
        cancelQuantity: row.status.cancel_quantity,
        price: row.order.price,
    } : undefined;
}

/** 無法轉換的回報不靜默丟棄：經 trading-state 提出待對帳（所有視窗）。authoritativeOrderId 為只有權威讀取能解除的委託 */
function untrackable(event: string, payload: unknown, authoritativeOrderId?: string) {
    const deal = event === 'deal' || (payload as { state?: unknown } | null)?.state === 'StockDeal';
    publishStreamEvent(UNTRACKABLE_EVENT, JSON.stringify({ deal, ...(authoritativeOrderId ? { authoritativeOrderId } : {}) }));
}

function onReport(event: string, raw: string) {
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { untrackable(event, null); return; }
    if (!esunTradeService.isEnvironmentKnown()) {
        // 還不知道 bridge 的環境：不能替回報指定帳戶；先同步，並標示這筆需要對帳
        void esunTradeService.refreshHealth();
        untrackable(event, payload);
        return;
    }
    const account = esunTradeService.getAccounts()[0] ?? null;
    const result = toEsunReportWire(event, payload, {
        environment: esunTradeService.getEnvironment(),
        account,
        exchangeOf: code => getCachedContract(code)?.exchange ?? undefined,
        lookup: knownOrder,
    });
    if (result.kind === 'skip') {
        // 舊 session（切換前環境）的事件：丟棄並重新同步環境
        if (result.reason === 'environment') void esunTradeService.refreshHealth();
        else untrackable(event, payload, result.reason === 'unit-unknown' ? result.orderId : undefined);
        return;
    }
    // 回報照常進管線（回報序號連續、通知照常）；操作別空白的失敗回報不會改本地委託
    publishStreamEvent('order_event', JSON.stringify(result.wire));
    if (result.unresolvedFailure) {
        publishStreamEvent(UNRESOLVED_FAILURE_EVENT, JSON.stringify({ orderId: result.orderId, opCode: result.unresolvedFailure.opCode }));
    }
    if (result.coveredBySnapshot) publishStreamEvent(COVERED_DEAL_EVENT, JSON.stringify({ orderId: result.orderId }));
}

function scheduleRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, delay);
}

function connect() {
    if (es || !started || !isStreamOwner() || typeof EventSource === 'undefined') return;
    let source: EventSource;
    try {
        // 新的 EventSource 不會帶原生的 Last-Event-ID：以 query 帶上（bridge 重播之後的事件，或送 resync）
        const resume = lastEventId ? `?last_event_id=${encodeURIComponent(lastEventId)}` : '';
        source = new EventSource(`${bridgeBase()}/esun/stream/orders${resume}`);
    } catch {
        scheduleRetry();
        return;
    }
    es = source;
    lastConnectAt = Date.now();
    if (status !== 'down') publishStatus('connecting');
    source.onopen = () => {
        if (es !== source) return;
        retryDelay = 1_000;
        activity();
        publishStatus('live');
        // 斷線期間 bridge 可能已切換環境或重新登入
        void esunTradeService.refreshHealth();
    };
    const noteId = (event: Event) => {
        const id = (event as MessageEvent).lastEventId;
        if (typeof id === 'string' && id) lastEventId = id;
    };
    for (const name of ['order', 'deal', 'order_event']) {
        source.addEventListener(name, (event) => {
            if (es !== source) return;
            activity();
            noteId(event);
            onReport(name, (event as MessageEvent).data);
        });
    }
    source.addEventListener('session', (event) => {
        if (es !== source) return;
        activity();
        noteId(event);
        publishStreamEvent(SESSION_EVENT, (event as MessageEvent).data);
    });
    source.addEventListener('resync', (event) => {
        if (es !== source) return;
        activity();
        noteId(event);
        // 一律轉送：bridge 只在 WS 重連（ws_reconnected）或 Last-Event-ID 無法補送時才送 resync
        publishStreamEvent(RESYNC_EVENT, (event as MessageEvent).data || '{}');
    });
    source.addEventListener('heartbeat', () => {
        if (es !== source) return;
        activity();
        // 心跳時重送狀態，讓之後才開的視窗也知道玉山串流是否連線中
        publishStatus('live');
    });
    source.onerror = () => {
        if (es !== source) return;
        publishStatus('down');
        if (source.readyState === 2 /* CLOSED */) {
            // 不會自動重連（例如 HTTP 錯誤）：自己重建
            source.close();
            es = null;
            scheduleRetry();
        }
        // CONNECTING：交給原生重連（保留 Last-Event-ID）
    };
}

function disconnect() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    es?.close();
    es = null;
}

/**
 * 立即重建連線（帶 last_event_id，bridge 補送期間的回報）。行情串流判定已死而重連時呼叫：
 * 同一支手機上的這條連線多半也已被切斷，而原生重連可能卡在連線中。剛建立不到 3 秒的不重建。
 */
export function reconnectEsunStreamNow(): void {
    if (!started || !isStreamOwner() || (es && Date.now() - lastConnectAt < 3_000)) return;
    const wasLive = status === 'live';
    disconnect();
    if (wasLive) publishStatus('down');
    retryDelay = 1_000;
    connect();
}

/** 擁有者的 live 連線超過 staleMs 沒有任何事件或心跳：關閉並以退避重建（帶 last_event_id） */
function reconnectIfStale(staleMs: number) {
    if (!es || status !== 'live' || !isStreamOwner()) return;
    if (Date.now() - lastActivity <= staleMs) return;
    disconnect();
    publishStatus('down');
    scheduleRetry();
}

function checkWatchdog() {
    reconnectIfStale(ESUN_STREAM_STALE_MS);
}

/** 回到前景：背景期間連線可能已死但仍顯示 live，不等 80 秒的看門狗 */
function onVisibilityChange() {
    if (document.visibilityState !== 'visible') return;
    reconnectIfStale(ESUN_STREAM_RESUME_STALE_MS);
    // 已斷線、正在等退避計時器（最長 30 秒，背景中還會更慢）：立即重連
    if (!es && retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
        connect();
    }
}

/** 啟動玉山回報串流（冪等）。只有行情串流的擁有者視窗會真的連線。 */
export function ensureEsunOrderStream(): void {
    if (started) return;
    started = true;
    void import('../trading-state').then(m => { tradingModule = m; }).catch(() => undefined);
    stops.push(
        onStreamEvent(STATUS_EVENT, raw => {
            try {
                const next = (JSON.parse(raw) as { status?: string }).status;
                if (next === 'live' || next === 'down' || next === 'connecting') applyStatus(next);
            } catch { /* malformed */ }
        }),
        onStreamEvent(SESSION_EVENT, raw => {
            try { esunTradeService.applySession(JSON.parse(raw) as EsunSessionInfo); } catch { /* malformed */ }
        }),
        onStreamEvent(RESYNC_EVENT, raw => {
            let payload: { reason?: unknown; cacheRefreshed?: unknown; wsOpen?: unknown } = {};
            try { payload = (JSON.parse(raw) ?? {}) as typeof payload; } catch { /* malformed: still a resync */ }
            signal({
                kind: 'resync',
                ...(typeof payload.reason === 'string' ? { reason: payload.reason } : {}),
                ...(typeof payload.cacheRefreshed === 'boolean' ? { cacheRefreshed: payload.cacheRefreshed } : {}),
                ...(typeof payload.wsOpen === 'boolean' ? { wsOpen: payload.wsOpen } : {}),
            });
        }),
        onStreamEvent(UNTRACKABLE_EVENT, raw => {
            let payload: { deal?: unknown; authoritativeOrderId?: unknown } = {};
            try { payload = (JSON.parse(raw) ?? {}) as typeof payload; } catch { /* malformed: still untrackable */ }
            const orderId = payload.authoritativeOrderId;
            signal({
                kind: 'untrackable',
                deal: payload.deal === true,
                ...(typeof orderId === 'string' && orderId ? { authoritativeOnly: { orderId } } : {}),
            });
        }),
        onStreamEvent(UNRESOLVED_FAILURE_EVENT, raw => {
            try {
                const { orderId, opCode } = JSON.parse(raw) as { orderId?: unknown; opCode?: unknown };
                if (typeof orderId === 'string' && orderId) signal({ kind: 'unresolved-failure', orderId, opCode: typeof opCode === 'string' ? opCode : '' });
            } catch { /* malformed */ }
        }),
        onStreamEvent(COVERED_DEAL_EVENT, raw => {
            try {
                const { orderId } = JSON.parse(raw) as { orderId?: unknown };
                if (typeof orderId === 'string' && orderId) signal({ kind: 'covered-deal', orderId });
            } catch { /* malformed */ }
        }),
        subscribeStreamOwner(() => {
            if (isStreamOwner()) connect();
            else disconnect();
        }),
    );
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange);
        stops.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
    }
    watchdog = setInterval(checkWatchdog, 5_000);
    connect();
}

/** 舊名稱（相容）：等同 ensureEsunOrderStream */
export const connectEsunOrderStream = ensureEsunOrderStream;

/** 停止玉山回報串流（測試與 HMR 用） */
export function stopEsunOrderStream(): void {
    disconnect();
    if (watchdog) clearInterval(watchdog);
    watchdog = null;
    stops.splice(0).forEach(stop => stop());
    started = false;
    status = 'idle';
    everLive = false;
    lastEventId = '';
}

import.meta.hot?.dispose(stopEsunOrderStream);
