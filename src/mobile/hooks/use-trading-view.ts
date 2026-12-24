// src/mobile/hooks/use-trading-view.ts — 只在用得到的部分改變時才重繪的交易狀態
//
// 持倉商品每筆成交都會重估市價並發布整份交易狀態（最多每 50 ms）；上游 useTradingState 每次都重繪。
// 讀取由殼層的 RiskPnlFeed（app.tsx）啟動，這裡只訂閱。

import { useMemo, useSyncExternalStore } from 'react';
import { dailyLossLimitReached } from '../../lib/risk';
import { getTradingState, subscribeTradingState } from '../../lib/trading-state';
import type { AccountedPosition } from '../../lib/types/portfolio';

type State = ReturnType<typeof getTradingState>;

/** 只隨市價變動的欄位（lib/trading-state markPosition） */
const PRICE_FIELDS: ReadonlySet<string> = new Set(['last_price', 'pnl']);
const sameHolding = (a: AccountedPosition, b: AccountedPosition) => a === b
    || [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => PRICE_FIELDS.has(k) || a[k as keyof AccountedPosition] === b[k as keyof AccountedPosition]);

/** 除了持倉的現價與損益，其他都一樣 */
export function sameExceptPrices(a: State, b: State): boolean {
    if (a === b) return true;
    return ([...new Set([...Object.keys(a), ...Object.keys(b)])] as (keyof State)[]).every(k => a[k] === b[k]
        || (k === 'positions' && a.positions.length === b.positions.length && a.positions.every((p, i) => sameHolding(p, b.positions[i]!))));
}

/**
 * 交易狀態，持倉的現價與損益改變時不重繪（下單面板：只用數量、條件與委託）。
 * 當日虧損上限跟著損益變：到達或解除時照樣重繪，面板的檢查才會更新。
 */
export function useTradingExceptPrices(): State {
    const read = useMemo(() => {
        let shown = getTradingState();
        let limit = dailyLossLimitReached();
        return () => {
            const next = getTradingState();
            const reached = dailyLossLimitReached();
            if (reached !== limit || !sameExceptPrices(shown, next)) {
                shown = next === shown ? { ...next } : next;
                limit = reached;
            }
            return shown;
        };
    }, []);
    return useSyncExternalStore(subscribeTradingState, read);
}
