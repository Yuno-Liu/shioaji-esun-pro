// src/mobile/lib/away-summary.ts — 回到 App 時整理「離開期間成交了什麼、哪些被拒」
//
// 做法：離開時記下每筆委託的成交量與是否被拒；回來並重新讀完委託後比一次，整理成一則通知（toast＋通知中心）。
// - 不多發請求：只看回前景時本來就會重讀的委託（resume-gate-runtime）與開機時的第一次讀取。
// - 玉山的成交不一定有時間，所以比「數量」，不比時間。
// - 去重：畫面看得到時收到的回報已經跳過通知，從差額扣掉。畫面隱藏時收到的回報使用者沒看到，不扣。
// - 離開不到 HIDDEN_THRESHOLD_MS 視為沒有離開（那段時間的通知還在畫面上）。
// - iOS 可能在背景把整頁丟掉：離開時的紀錄也寫進 localStorage，重新開啟時接著比。沒有紀錄（第一次開）就不整理。
//   只存委託編號的雜湊、成交量與是否被拒，不存帳號、商品、價格或委託編號原文；讀出後立即移除。
// - 只報告結果，沒有任何送單、改單或刪單。

import { getAccountState } from '../../lib/account-store';
import { esunTradeService } from '../../lib/esun';
import { isEsunAccount } from '../../lib/esun/order-mapping';
import { orderQtyUnit } from '../../lib/odd-lot';
import { isRefusalReport, isOrderRefused } from '../../lib/order-refusal';
import type { DealReport, OrderEventReport } from '../../lib/order-report';
import { isDealOf, isUnidentified, orderRowId } from '../../lib/shared-order';
import { onOrderEvent } from '../../lib/stream';
import { notify } from '../../lib/trade';
import { getTradingState, subscribeTradingState, type TradingState } from '../../lib/trading-state';
import type { AccountedTrade } from '../../lib/types/order';
import { awayNotice, type AwayItem } from './away-notice';
import { HIDDEN_THRESHOLD_MS } from './resume-gate';
import { getResumeGate, subscribeResumeGate } from './resume-gate-runtime';

export const AWAY_KEY = 'sj-mobile-away-v1';
/** [成交量, 被拒 1／0, 委託日（台北，從 1970 起第幾天；不知道為 0）] */
type Row = [number, 0 | 1, number];

export interface AwayBaseline {
    v: 1;
    /** 離開的時間（ms） */
    at: number;
    env: string;
    /** 玉山是模擬或正式；不知道為空字串 */
    esun: string;
    /** 離開時已讀過委託的帳戶（雜湊） */
    accounts: string[];
    rows: Record<string, Row>;
}

const DAY_MS = 86_400_000;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** 53-bit 雜湊（cyrb53）：只用來比對同一筆，不把編號原文寫進儲存 */
export function hashKey(text: string): string {
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const accountText = (a: { account_type: string; broker_id: string; account_id: string }) => `${a.account_type}:${a.broker_id}:${a.account_id}`;
const accountOf = (t: AccountedTrade) => t.account ?? t.order.account;
function rowKey(t: AccountedTrade): string {
    const a = accountOf(t);
    return hashKey(`${a ? accountText(a) : ''}|${orderRowId(t)}`);
}
/** 委託時間（ms）；不知道為 0 */
function orderMs(t: AccountedTrade): number {
    const ts = num(t.status.order_ts);
    return ts > 1e12 ? ts : ts * 1000;
}
const dayNo = (ms: number) => (ms > 0 ? Math.floor((ms + 8 * 3_600_000) / DAY_MS) : 0);

/** 離開當下的紀錄；委託還沒完整讀過時沒有依據，回 null */
export function awayBaseline(state: Pick<TradingState, 'trades' | 'ordersSnapshotEnv'>, accounts: readonly { account_type: string; broker_id: string; account_id: string }[], at: number, esun = ''): AwayBaseline | null {
    if (!state.ordersSnapshotEnv) return null;
    const rows: Record<string, Row> = {};
    for (const t of state.trades) {
        if (!isUnidentified(t)) rows[rowKey(t)] = [num(t.status.deal_quantity), isOrderRefused(t) ? 1 : 0, dayNo(orderMs(t))];
    }
    return { v: 1, at, env: state.ordersSnapshotEnv, esun, accounts: accounts.map(a => hashKey(accountText(a))), rows };
}

const sameMarket = (t: AccountedTrade, r: OrderEventReport) => (r.market === 'futures') === (accountOf(t)?.account_type === 'F');

function shownDealt(t: AccountedTrade, shown: readonly OrderEventReport[]): number {
    return shown.reduce((n, r) => (r.kind === 'deal' && sameMarket(t, r) && isDealOf(t, r as DealReport) ? n + r.quantity : n), 0);
}
const shownRefused = (t: AccountedTrade, shown: readonly OrderEventReport[]) =>
    shown.some(r => r.kind === 'order' && isRefusalReport(r) && sameMarket(t, r) && r.id === t.order.id);

/**
 * 離開期間（baseline.at 到 returnedAt）新增的成交與被拒。
 * shown＝回來之後已跳過通知的回報；earlier＝離開之前跳過的（只用在離開時委託清單還沒有的那幾筆）。
 */
export function awayItems(
    baseline: AwayBaseline,
    trades: readonly AccountedTrade[],
    returnedAt: number,
    shown: readonly OrderEventReport[] = [],
    earlier: readonly OrderEventReport[] = [],
): AwayItem[] {
    const items: AwayItem[] = [];
    for (const t of trades) {
        // 沒有可分辨的編號：無法比對，也點不開
        if (isUnidentified(t)) continue;
        const placed = orderMs(t);
        // 回來之後才下的單不是離開期間的事
        if (placed > returnedAt) continue;
        const known = baseline.rows[rowKey(t)];
        // 編號可能隔天重複使用：委託日不同就是另一筆
        const base = known && (!known[2] || !placed || known[2] === dayNo(placed)) ? known : null;
        if (!base) {
            // 離開時沒有這一筆：那個帳戶當時讀過，或委託時間在離開之後，才算離開期間的新委託
            const a = accountOf(t);
            const read = !!a && baseline.accounts.includes(hashKey(accountText(a)));
            if (!read && !(placed >= baseline.at)) continue;
        }
        const seen = base ? shown : [...earlier, ...shown];
        const filled = num(t.status.deal_quantity) - (base?.[0] ?? 0) - shownDealt(t, seen);
        // 離開前就送出、清單卻還沒有的被拒單：送出的回應已經說明過
        const answered = !base && placed > 0 && placed < baseline.at;
        const rejected = isOrderRefused(t) && !base?.[1] && !answered && !shownRefused(t, seen);
        if (!(filled > 0) && !rejected) continue;
        const st = t.contract.security_type;
        const total = num(t.order.quantity);
        items.push({
            tradeId: orderRowId(t),
            kind: filled > 0 ? 'filled' : 'rejected',
            code: t.contract.code,
            name: t.contract.name?.trim() && t.contract.name.trim() !== t.contract.code ? t.contract.name.trim() : '',
            side: t.order.action === 'Buy' ? '買進' : '賣出',
            quantity: filled > 0 ? filled : total,
            unit: orderQtyUnit(st === 'FUT' || st === 'OPT', t.order.order_lot),
            partial: filled > 0 && num(t.status.deal_quantity) < total - num(t.status.cancel_quantity),
        });
    }
    return items;
}

// ---- 儲存 ----

/** 讀出並立即移除：用過或壞掉的紀錄都不留 */
export function takeStoredBaseline(): AwayBaseline | null {
    try {
        const raw = localStorage.getItem(AWAY_KEY);
        if (!raw) return null;
        localStorage.removeItem(AWAY_KEY);
        const b = JSON.parse(raw) as AwayBaseline;
        const valid = b?.v === 1 && Number.isFinite(b.at) && typeof b.env === 'string' && typeof b.esun === 'string' && Array.isArray(b.accounts) && !!b.rows && typeof b.rows === 'object';
        return valid ? b : null;
    } catch {
        return null;
    }
}
function store(b: AwayBaseline | null): void {
    try {
        if (b) localStorage.setItem(AWAY_KEY, JSON.stringify(b));
        else localStorage.removeItem(AWAY_KEY);
    } catch {
        // 無法寫入：頁面被丟掉時就不整理
    }
}

// ---- 執行期 ----

interface Pending {
    baseline: AwayBaseline;
    returnedAt: number;
}
/** 畫面看得到時收到、已經跳過通知的回報 */
interface Shown {
    ev: OrderEventReport;
    key: string;
    at: number;
}
const SHOWN_LIMIT = 200;

function esunEnv(): string {
    const s = esunTradeService.getSnapshot();
    return s.environmentKnown ? s.environment : '';
}

/** 開始監看離開與回來；回傳停止函式 */
export function startAwaySummary(): () => void {
    if (typeof document === 'undefined') return () => undefined;
    const hidden = () => document.visibilityState === 'hidden';
    let left: AwayBaseline | null = null;
    let pending: Pending | null = null;
    let shown: Shown[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stored = takeStoredBaseline();
    if (stored && hidden()) left = stored;
    else if (stored) pending = { baseline: stored, returnedAt: Date.now() };

    const evaluate = () => {
        timer = undefined;
        if (!pending || hidden()) return;
        const { baseline, returnedAt } = pending;
        const state = getTradingState();
        const gate = getResumeGate().state;
        // 還沒讀完委託（ordersSnapshotEnv 要整批讀成功才有值）：等下一次更新
        if (gate === 'resyncing' || gate === 'failed' || state.loading || !state.ordersSnapshotEnv) return;
        // 模擬／正式或伺服器不同：不是同一批委託，不比
        if (state.ordersSnapshotEnv !== baseline.env) { pending = null; return; }
        const esun = esunEnv();
        const trades = baseline.esun && esun && baseline.esun !== esun ? state.trades.filter(t => !isEsunAccount(accountOf(t))) : state.trades;
        const items = awayItems(
            baseline, trades, returnedAt,
            shown.filter(s => s.at >= returnedAt).map(s => s.ev),
            shown.filter(s => s.at < returnedAt).map(s => s.ev),
        );
        const complete = gate === 'ready';
        // 沒讀完又沒看到變動：不當成「沒有變動」，等下一次讀完
        if (!complete && items.length === 0) return;
        pending = null;
        const notice = awayNotice(items, !complete);
        if (notice) notify(notice);
    };
    // 延後到同一輪事件之後：ResumeGate 先進入 resyncing、回報先記進 shown，再比
    const schedule = () => {
        if (pending && timer === undefined) timer = setTimeout(evaluate, 0);
    };

    const leave = () => {
        clearTimeout(timer);
        timer = undefined;
        if (left) return; // visibilitychange 與 pagehide 都會來
        const state = getTradingState();
        const waiting = pending;
        // 上次離開的還沒整理就又離開：沿用原本的紀錄，已經跳過通知的先算進去
        left = waiting
            ? foldShown(waiting.baseline, state.trades, shown.filter(s => s.at >= waiting.returnedAt).map(s => s.ev))
            : awayBaseline(state, getAccountState().accounts, Date.now(), esunEnv());
        store(left);
    };
    const back = () => {
        const baseline = left;
        left = null;
        store(null);
        if (!baseline) return;
        const now = Date.now();
        // 剛離開就回來：通知還在畫面上，不重複整理（沒整理完的舊紀錄照常接著比）
        if (!pending && now - baseline.at < HIDDEN_THRESHOLD_MS) return;
        pending = { baseline, returnedAt: now };
        schedule();
    };
    const onVisibility = () => (hidden() ? leave() : back());
    const onPageShow = () => { if (left && !hidden()) back(); };

    const offOrder = onOrderEvent(ev => {
        if (hidden()) return;
        const key = ev.eventId || JSON.stringify(ev.raw);
        if (shown.some(s => s.key === key)) return;
        shown = [...shown.slice(1 - SHOWN_LIMIT), { ev, key, at: Date.now() }];
    });
    const offGate = subscribeResumeGate(schedule);
    const offTrading = subscribeTradingState(schedule);
    document.addEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', leave);
        window.addEventListener('pageshow', onPageShow);
    }
    schedule();
    return () => {
        clearTimeout(timer);
        offOrder();
        offGate();
        offTrading();
        document.removeEventListener('visibilitychange', onVisibility);
        if (typeof window !== 'undefined') {
            window.removeEventListener('pagehide', leave);
            window.removeEventListener('pageshow', onPageShow);
        }
    };
}

/** 把已經跳過通知的成交與被拒算進紀錄，之後不再重複 */
function foldShown(baseline: AwayBaseline, trades: readonly AccountedTrade[], shown: readonly OrderEventReport[]): AwayBaseline {
    if (shown.length === 0) return baseline;
    const rows = { ...baseline.rows };
    for (const t of trades) {
        if (isUnidentified(t)) continue;
        const dealt = shownDealt(t, shown);
        const refused = shownRefused(t, shown);
        if (dealt === 0 && !refused) continue;
        const key = rowKey(t);
        const base = rows[key];
        rows[key] = [(base?.[0] ?? 0) + dealt, refused || base?.[1] ? 1 : 0, base?.[2] ?? dayNo(orderMs(t))];
    }
    return { ...baseline, rows };
}
