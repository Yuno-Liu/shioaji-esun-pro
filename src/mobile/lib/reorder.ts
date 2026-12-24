// src/mobile/lib/reorder.ts — 「再下一筆」：由一筆委託組出下單面板的開啟要求（純函式，不送出）
//
// 帶入商品、方向、原委託數量、單位、信用條件、價別、效期、倉別。價格不帶（下單面板自己取現在的價），之前的價只當說明。
// 回傳 null＝不提供：結果未確認的委託（重下可能變兩筆）、手機不能下的種類（美股、組合、興櫃、定盤、鉅額、借券）。
import { contractMarket, type ContractMarket } from '../../lib/contract-market';
import { FUTURES_OCTYPES, ORDER_TYPES, priceTypesFor } from '../../lib/order-conditions';
import { isResultUnknown } from '../../lib/order-refusal';
import { unbookedKind } from '../../lib/order-status-label';
import type { FuturesOCType, FuturesPriceType, OrderStatusName, Trade } from '../../lib/types/order';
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

export function reorderRequest(trade: Trade): ReorderRequest | null {
    const { contract, order, status } = trade;
    const market = reorderMarket(trade);
    if (!market || !contract.code || (order.action !== 'Buy' && order.action !== 'Sell')) return null;
    const known = KNOWN.includes(status.status) || unbookedKind(trade) === 'reserved';
    if (!known || isResultUnknown(trade, true)) return null;
    const { original, filled } = fillProgress(trade);
    if (!Number.isSafeInteger(original) || original <= 0) return null;
    const lot = order.order_lot || 'Common';
    const cond = order.order_cond || 'Cash';
    if (market === 'S' && (!LOTS.includes(lot) || !CONDS.includes(cond))) return null;
    // 認不得的條件不猜成別的：不提供
    const priceType = (order.price_type || 'LMT') as FuturesPriceType;
    const orderType = order.order_type || 'ROD';
    const octype = (order.octype || 'Auto') as FuturesOCType;
    if (!priceTypesFor(market === 'F').includes(priceType) || !ORDER_TYPES.includes(orderType)) return null;
    if (market === 'F' && !FUTURES_OCTYPES.some(o => o.value === octype)) return null;
    const avg = avgFillText(trade);
    return {
        code: contract.code,
        action: order.action,
        source: 'other',
        quantity: original,
        priceType,
        orderType,
        ...(market === 'S'
            // 整股、現股就是面板的預設：不帶，條件列才不會一開啟就展開
            ? {
                ...(lot === 'Common' ? {} : { lot: lot as TicketLot }),
                ...(cond === 'Cash' ? {} : { cond: cond as TicketCond }),
                ...(order.daytrade_short ? { daytradeShort: true } : {}),
            }
            : { octype }),
        previous: {
            price: `委託價 ${orderPriceText(trade)}${avg ? `、成交均價 ${avg}` : ''}`,
            quantity: original,
            filled,
            unit: orderUnitOf(trade),
            account: tradeAccountOf(trade),
        },
    };
}
