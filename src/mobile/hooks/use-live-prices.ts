// src/mobile/hooks/use-live-prices.ts — 委託列的「現價」與改價面板的「買一／賣一／成交」：只給現在的價，否則是 null
//
// 規則同下單面板（use-mobile-ticket），用同一組 hook：訂閱中斷過的成交與五檔不算（use-paced-quote），沒有可用的成交時
// 重讀一次快照（use-live-snapshot），上一個時段的價不算（lib/session-market）。這裡不帶入價格，所以不確定時一律不給，沒有退路。
// 盤中零股只看零股的成交，不用整股的成交與快照（#204）。
import { useLastOpen } from '../../hooks/use-session-values';
import { marketTime } from '../../lib/display-book';
import { realTrade } from '../../lib/trial-frame';
import type { ContractInfo } from '../../lib/types/contract';
import { sessionMarket } from '../lib/session-market';
import { useLiveSnapshot } from './use-live-snapshot';
import { sameBest, usePacedQuote } from './use-paced-quote';

/** 委託列的現價最快多久更新一次 */
export const ROW_PRICE_MS = 500;

// 不從 use-mobile-ticket 匯入同樣的小函式：那會讓委託頁載入整個送單流程
const positive = (v: string | number | null | undefined): number | null => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
/** 第一個有價格的檔位：市價單排在前面時價格是 0，跳過 */
const best = (prices: readonly string[] | undefined): number | null => positive(prices?.find(p => positive(p) !== null));

export interface LivePrices {
    last: number | null;
    bid1: number | null;
    ask1: number | null;
}

/** tickOnly（委託列）：只訂成交，沒有買一、賣一，更新也比較慢 */
export function useLivePrices(contract: ContractInfo, { oddLot = false, tickOnly = false }: { oddLot?: boolean; tickOnly?: boolean } = {}): LivePrices {
    const quote = usePacedQuote(contract.code, { oddLot, same: sameBest, ...(tickOnly ? { tickOnly, every: ROW_PRICE_MS } : {}) });
    const opened = useLastOpen(contract);
    const trade = quote?.tradeOld ? undefined : realTrade(quote);
    const { snapshot } = useLiveSnapshot(contract, !oddLot && (!trade || marketTime(trade.date, trade.time) < opened), opened);
    const market = sessionMarket(quote, trade, oddLot ? undefined : snapshot, opened);
    return {
        last: market.unproven ? null : positive(market.trade?.close) ?? positive(market.snapshot?.close),
        bid1: tickOnly ? null : best(quote?.bidask?.bid_price),
        ask1: tickOnly ? null : best(quote?.bidask?.ask_price),
    };
}
