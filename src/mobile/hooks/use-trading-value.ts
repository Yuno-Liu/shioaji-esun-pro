// src/mobile/hooks/use-trading-value.ts — 交易狀態裡的一個值（分頁列的未成交筆數、是否需要對帳）
//
// 持倉商品每筆成交都會重估市價並發布整份交易狀態（最多每 50 ms）；上游 useTradingState 每次都重繪。
// 讀取由殼層的 RiskPnlFeed（app.tsx）啟動，這裡只訂閱。

import { useSyncExternalStore } from 'react';
import { getTradingState, subscribeTradingState } from '../../lib/trading-state';

/** pick 回傳字串、數字或布林：值沒變就不重繪 */
export function useTradingValue<T extends string | number | boolean>(pick: (state: ReturnType<typeof getTradingState>) => T): T {
    return useSyncExternalStore(subscribeTradingState, () => pick(getTradingState()));
}
