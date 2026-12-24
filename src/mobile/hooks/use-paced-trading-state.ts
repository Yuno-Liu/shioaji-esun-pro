// src/mobile/hooks/use-paced-trading-state.ts — 持倉頁顯示用的交易狀態：現價與損益每秒最多更新約 4 次
//
// 持有的商品每筆成交都會發布整份交易狀態（最多每 50 ms），整頁的淨損益、排序、分組與合計都要重算。
// 讀取由殼層的 RiskPnlFeed（app.tsx）啟動，這裡只訂閱。

import { useMemo, useSyncExternalStore } from 'react';
import { useAccounts } from '../../lib/account-store';
import { getTradingState, subscribeTradingState } from '../../lib/trading-state';
import { accountKeyOf } from '../components/position-metrics';
import { sameExceptPrices } from './use-trading-view';

type State = ReturnType<typeof getTradingState>;

export const PRICE_REPAINT_MS = 250;

/** 只有現價與損益改變時才等；數量、委託、查詢狀態等其他改變立即顯示 */
function pacedPrices() {
    let shown = getTradingState();
    let shownAt = 0;
    return {
        get: () => shown,
        subscribe(notify: () => void): () => void {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const show = () => {
                clearTimeout(timer);
                timer = undefined;
                shown = getTradingState();
                shownAt = Date.now();
                notify();
            };
            const onState = () => {
                const next = getTradingState();
                if (next === shown) return;
                const wait = sameExceptPrices(shown, next) ? shownAt + PRICE_REPAINT_MS - Date.now() : 0;
                if (wait <= 0) show();
                else timer ??= setTimeout(show, wait);
            };
            const off = subscribeTradingState(onState);
            onState(); // 建立到訂閱之間可能有新的
            return () => { off(); clearTimeout(timer); };
        },
    };
}

/** 持倉頁顯示用的交易狀態（margin 同上游 useTradingState）。平倉不讀這份，送出前一律用 getTradingState() 的最新資料 */
export function usePacedTradingState(): State & { margin?: NonNullable<State['funds']>[number]['margin'] } {
    const store = useMemo(pacedPrices, []);
    const state = useSyncExternalStore(store.subscribe, store.get);
    const futures = accountKeyOf(useAccounts().selectedFutures);
    return { ...state, margin: futures ? state.funds?.find(f => accountKeyOf(f.account) === futures)?.margin : undefined };
}
