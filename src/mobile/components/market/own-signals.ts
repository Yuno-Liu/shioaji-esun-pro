// src/mobile/components/market/own-signals.ts — 盤中異動的範圍（全部｜自選｜持倉｜自選＋持倉）
//
// - 自選＝常駐 WatchlistProvider 的 serverLists：全部自選清單的成員，不只目前選的那一份；只取台股股票（掃描訊號只有股票與 ETF）。
// - 持倉＝交易狀態裡各帳戶的台股持股（數量大於 0）；期貨、選擇權的代碼對不到股票訊號。
//   兩者都是記憶體裡現有的資料，本檔不發任何請求。
// - lib/market-pulse 只留全市場最新 250 筆，行情熱絡時自選股的訊號很快被擠掉，所以自選、持倉各自另存最近 OWN_SIGNAL_LIMIT 筆：
//   訊號一到就比對留下（不管目前選哪個範圍、不等畫面更新）。清單或持倉改變時，再從 lib 還留著的訊號補一次。
// - 只留最新一個交易日的訊號。
// - 只在盤中異動分段開著、App 在前景時收集（與訂閱相同）；離開再進入仍看得到之前收到的。

import { useEffect, useMemo, useReducer } from 'react';
import { tradingDate } from '../../../lib/index-volume';
import { getMarketPulseSnapshot, subscribeMarketPulse } from '../../../lib/market-pulse';
import type { ServerWatchlist } from '../../../lib/shioaji';
import type { ReconcileReason, TradingQueryStatus } from '../../../lib/trading-state';
import type { ScannerSignalEvent } from '../../../lib/types/market';
import type { AccountedPosition } from '../../../lib/types/portfolio';

export type SignalScope = 'all' | 'watch' | 'held' | 'both';

export const SCOPE_OPTIONS: readonly { value: SignalScope; label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'watch', label: '自選' },
    { value: 'held', label: '持倉' },
    { value: 'both', label: '自選＋持倉' },
];

export const SIGNAL_SCOPE_KEY = 'sj-mobile-signal-scope-v1';

export function loadSignalScope(): SignalScope {
    try {
        const saved = localStorage.getItem(SIGNAL_SCOPE_KEY);
        return SCOPE_OPTIONS.find(o => o.value === saved)?.value ?? 'all';
    } catch {
        return 'all';
    }
}

export function saveSignalScope(scope: SignalScope): void {
    try {
        localStorage.setItem(SIGNAL_SCOPE_KEY, scope);
    } catch {
        // 無痕模式、配額或停用儲存：本次仍生效
    }
}

// ---- 哪些股票算自己的 ----

/** 讀到了沒：ok＝可以用；old＝用得到，但可能不是最新；其餘＝還沒有可以用的資料 */
export type OwnStatus = 'ok' | 'old' | 'loading' | 'failed';

/** 代碼排序後以逗號相連：內容沒變就是同一個字串，持倉每筆成交重估市價時畫面不重繪 */
const signature = (codes: Iterable<string>) => [...new Set(codes)].sort().join(',');

export function watchStockCodes(lists: readonly ServerWatchlist[]): string {
    return signature(lists.flatMap(l => l.contracts)
        // 舊清單的成員可能沒有型別
        .filter(c => c.region !== 'US' && (c.security_type === 'STK' || !c.security_type))
        .map(c => c.code));
}

export function watchStatus(wl: { serverLists: readonly ServerWatchlist[]; loading: boolean; loadError: boolean } | null): OwnStatus {
    if (!wl) return 'failed';
    if (wl.serverLists.length > 0) return wl.loadError ? 'old' : 'ok';
    return wl.loading ? 'loading' : wl.loadError ? 'failed' : 'ok';
}

export function heldStockCodes(positions: readonly AccountedPosition[]): string {
    return signature(positions
        .filter(p => p.quantity > 0 && (!p.account || p.account.account_type === 'S'))
        .map(p => p.code));
}

/** 成本估算不影響有哪些股票 */
const COST_ONLY: ReconcileReason = 'cost-estimate';

export function heldStatus(query: Pick<TradingQueryStatus, 'updatedAt' | 'error' | 'reasons' | 'failure'>): OwnStatus {
    const doubt = !!query.failure || query.reasons.some(r => r !== COST_ONLY);
    if (query.updatedAt === null) return doubt || query.error ? 'failed' : 'loading';
    return doubt ? 'old' : 'ok';
}

// ---- 訊號 ----

/** 只留最新一個交易日（陣列最新在前） */
export function latestDaySignals(signals: readonly ScannerSignalEvent[]): readonly ScannerSignalEvent[] {
    const day = tradingDate(signals[0]?.quote.date);
    if (!day || signals.every(s => tradingDate(s.quote.date) === day)) return signals;
    return signals.filter(s => tradingDate(s.quote.date) === day);
}

export const OWN_SIGNAL_LIMIT = 250;

/** 一組代碼（自選或持倉）收到的訊號，最新在前 */
export class OwnSignals {
    private rows: readonly ScannerSignalEvent[] = [];
    private codes: ReadonlySet<string> = new Set();
    /** 上次看到的最新一筆：之後只看比它新的 */
    private head: ScannerSignalEvent | undefined;

    list(): readonly ScannerSignalEvent[] {
        return this.rows;
    }

    /** signals：lib 的陣列（最新在前、原地變動） */
    collect(signals: readonly ScannerSignalEvent[]): void {
        const seen = this.head ? signals.indexOf(this.head) : -1;
        const fresh = seen < 0 ? signals : signals.slice(0, seen);
        this.head = signals[0];
        const mine = fresh.filter(s => this.codes.has(s.quote.code));
        if (mine.length > 0) this.keep([...mine, ...this.rows]);
    }

    /** 換一組代碼：不在裡面的拿掉，新加的從 lib 還留著的訊號補 */
    setCodes(codes: ReadonlySet<string>, signals: readonly ScannerSignalEvent[]): void {
        this.codes = codes;
        this.head = signals[0];
        // 不在 lib 裡的都比 lib 最舊的還早，接在後面順序不變
        const inLib = new Set(signals);
        this.keep([...signals, ...this.rows.filter(s => !inLib.has(s))].filter(s => codes.has(s.quote.code)));
    }

    private keep(rows: readonly ScannerSignalEvent[]): void {
        this.rows = latestDaySignals(rows).slice(0, OWN_SIGNAL_LIMIT);
    }
}

/** 自選＋持倉：同一筆只列一次，依收到的時間新的在前 */
export function mergeSignals(a: readonly ScannerSignalEvent[], b: readonly ScannerSignalEvent[]): readonly ScannerSignalEvent[] {
    return latestDaySignals([...new Set([...a, ...b])].sort((x, y) => y.received_at - x.received_at));
}

/** 模組層：離開分段再回來仍看得到之前收到的（同 lib 的 250 筆） */
const watchSignals = new OwnSignals();
const heldSignals = new OwnSignals();

/** codes 為 null＝還沒讀到，保留原本收集的 */
function useCollector(store: OwnSignals, codes: string | null, active: boolean, changed: () => void): void {
    useEffect(() => {
        if (codes === null) return;
        store.setCodes(new Set(codes ? codes.split(',') : []), getMarketPulseSnapshot().signals);
        changed();
    }, [store, codes, changed]);
    useEffect(() => {
        if (!active) return undefined;
        const collect = () => store.collect(getMarketPulseSnapshot().signals);
        collect();
        const stop = subscribeMarketPulse(collect);
        return () => { stop(); };
    }, [store, active]);
}

/** 收集並依範圍取出訊號。version：畫面節流後的 market-pulse 版本 */
export function useScopedSignals(scope: SignalScope, codes: { watch: string | null; held: string | null }, active: boolean, version: number): readonly ScannerSignalEvent[] {
    const [changes, changed] = useReducer((n: number) => n + 1, 0);
    useCollector(watchSignals, codes.watch, active, changed);
    useCollector(heldSignals, codes.held, active, changed);
    // 還沒讀到的那一邊先不列（換環境後可能還是上一個環境的持倉）
    const noWatch = codes.watch === null;
    const noHeld = codes.held === null;
    return useMemo(() => {
        // lib 的陣列原地變動：複製一份，畫面才知道內容變了
        if (scope === 'all') return latestDaySignals([...getMarketPulseSnapshot().signals]);
        const watch = scope === 'held' || noWatch ? [] : watchSignals.list();
        const held = scope === 'watch' || noHeld ? [] : heldSignals.list();
        return watch.length > 0 && held.length > 0 ? mergeSignals(watch, held) : watch.length > 0 ? watch : held;
        // version、changes：收到新訊號、換代碼時重算
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scope, noWatch, noHeld, version, changes]);
}
