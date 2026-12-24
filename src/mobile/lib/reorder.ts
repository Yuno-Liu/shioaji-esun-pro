// src/mobile/lib/reorder.ts — 「再下一筆」：由一筆委託組出下單面板的開啟要求（純函式，不送出）
//
// 帶入商品、方向、委託數量（減量過的帶減量後的）、單位、信用條件、當沖先賣、價別、效期、倉別。
// 價格不帶（下單面板自己取現在的價），之前的價只當說明。
// 回傳 null＝不提供：結果未確認的委託（重下可能變兩筆）、手機不能下的種類（美股、組合、興櫃、定盤、鉅額、借券），
// 以及有任何一個條件不能確定的委託：重下不可以變成另一種交易（例如當沖先賣變成賣掉手上的股票），所以缺的欄位一律不補預設值。
import { contractMarket, type ContractMarket } from '../../lib/contract-market';
import { esunQuantityConflictOf, esunUnresolvedFailureOf, isEsunAccount } from '../../lib/esun/order-mapping';
import { isOddLot } from '../../lib/odd-lot';
import { FUTURES_OCTYPES, ORDER_TYPES, priceTypesFor } from '../../lib/order-conditions';
import { isResultUnknown } from '../../lib/order-refusal';
import { unbookedKind } from '../../lib/order-status-label';
import { stockOrderConditions, type StockOrderConditions } from '../../lib/stock-order-conditions';
import { ACTIVE_ORDER_STATUSES, type FuturesOCType, type FuturesPriceType, type OrderStatusName, type Trade } from '../../lib/types/order';
import { avgFillText, orderPriceText, orderUnitOf, tradeAccountOf } from '../components/order-action-sheet';
import type { openTicket, TicketCond, TicketLot } from './mobile-store';
import { fillProgress } from './order-fills';

/** 結果確定的狀態。不在這裡的（含之後新增的）都不提供 */
const KNOWN: readonly OrderStatusName[] = ['PreSubmitted', 'Submitted', 'PartFilled', 'Filled', 'Cancelled', 'Failed'];
const LOTS: readonly string[] = ['Common', 'IntradayOdd', 'Odd'] satisfies TicketLot[];
const CONDS: readonly string[] = ['Cash', 'MarginTrading', 'ShortSelling'] satisfies TicketCond[];

export type ReorderRequest = Parameters<typeof openTicket>[0];

/** 委託走哪個市場（證券／期貨帳戶）；手機不能下單的回 null */
export function reorderMarket(trade: Trade): ContractMarket | null {
    const { security_type, region, exchange } = trade.contract;
    return region === 'US' || exchange === 'OES' ? null : contractMarket(security_type);
}

/**
 * 股票委託的信用條件與是不是現股當沖先賣；不能確定時回 null，不猜。
 * 永豐的委託列不帶 daytrade_short，玉山的委託列把認不得的交易類別（信用當沖、空白）也寫成現股：
 * 這兩種都要靠本 App 送單時記下的條件（只有今天、這個瀏覽器送的才有）。
 */
function stockConditions(trade: Trade): StockOrderConditions | null {
    const { order } = trade;
    const account = tradeAccountOf(trade);
    const recorded = stockOrderConditions(account ?? undefined, order);
    const cond = order.order_cond || recorded?.cond;
    const short = order.daytrade_short ?? recorded?.daytradeShort;
    if (!cond || (recorded && (recorded.cond !== cond || recorded.daytradeShort !== short))) return null;
    if (cond !== 'Cash') return { cond, daytradeShort: false };
    if (!recorded && !short && (!account || isEsunAccount(account))) return null;
    // 買進與零股沒有當沖先賣；整股賣出一定要知道
    if (order.action === 'Buy' || isOddLot(order.order_lot)) return { cond, daytradeShort: false };
    return typeof short === 'boolean' ? { cond, daytradeShort: short } : null;
}

/** 委託頁的待對帳訊息點名這一筆玉山委託（lib/esun/dispatch 的訊息都寫「委託 編號 」）：結果還沒確認 */
export function isNamedInReconcile(trade: Trade, ordersError: string | null | undefined): boolean {
    return !!ordersError && isEsunAccount(tradeAccountOf(trade)) && ordersError.includes(`委託 ${trade.order.id} `);
}

export function reorderRequest(trade: Trade): ReorderRequest | null {
    const { contract, order, status } = trade;
    const market = reorderMarket(trade);
    if (!market || !contract.code || (order.action !== 'Buy' && order.action !== 'Sell')) return null;
    const known = KNOWN.includes(status.status) || unbookedKind(trade) === 'reserved';
    if (!known || isResultUnknown(trade, true) || esunUnresolvedFailureOf(trade) || esunQuantityConflictOf(trade)) return null;
    const { original, filled, cancelled, effective } = fillProgress(trade);
    // 還有未成交量時，已取消的一定是減量；已結束的分不出減量與刪單，照原委託量帶入並在下單面板說明
    const reduced = ACTIVE_ORDER_STATUSES.has(status.status) && cancelled > 0 && effective > filled;
    const quantity = reduced ? effective : original;
    if (!Number.isSafeInteger(quantity) || quantity <= 0) return null;
    // 缺的、認不得的條件不猜成別的：不提供
    const lot = order.order_lot ?? '';
    const credit = market === 'S' ? stockConditions(trade) : null;
    if (market === 'S' && (!LOTS.includes(lot) || !credit || !CONDS.includes(credit.cond))) return null;
    const priceType = order.price_type as FuturesPriceType;
    const orderType = order.order_type;
    const octype = order.octype as FuturesOCType;
    if (!priceTypesFor(market === 'F').includes(priceType) || !orderType || !ORDER_TYPES.includes(orderType)) return null;
    if (market === 'F' && !FUTURES_OCTYPES.some(o => o.value === octype)) return null;
    const avg = avgFillText(trade);
    return {
        code: contract.code,
        action: order.action,
        source: 'other',
        quantity,
        priceType,
        orderType,
        ...(credit
            // 整股、現股就是面板的預設：不帶，條件列才不會一開啟就展開
            ? {
                ...(lot === 'Common' ? {} : { lot: lot as TicketLot }),
                ...(credit.cond === 'Cash' ? {} : { cond: credit.cond as TicketCond }),
                ...(credit.daytradeShort ? { daytradeShort: true } : {}),
            }
            : { octype }),
        previous: {
            price: `委託價 ${orderPriceText(trade)}${avg ? `、成交均價 ${avg}` : ''}`,
            quantity,
            original,
            filled,
            cancelled,
            unit: orderUnitOf(trade),
            account: tradeAccountOf(trade),
        },
    };
}
