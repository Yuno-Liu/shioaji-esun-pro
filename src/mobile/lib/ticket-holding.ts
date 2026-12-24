// src/mobile/lib/ticket-holding.ts — 下單面板的「這檔持有多少、現在可賣（可平）多少」與「全部／一半」數量
//
// - 可平量沿用 src/lib/conditional/exit-intent.ts 的 manualExitCheck（已扣同方向掛單與剛送出、還沒進委託清單的平倉）：
//   現股賣出、現沖先賣回補、期貨／選擇權都由它回答。同一檔同時有現股與信用時它不分開算，所以先只留現股的列與委託再問。
//   交給它的帳戶、代碼、現股列必須是真的：它會依現股持有量釋放記著的平倉，內容不對會放掉不該放的。
// - 它不處理信用部位：融資賣出、融券回補用 stockExitFor 的規則加 remainingWorkingOrderQuantity 扣掛單。
// - 合約沒有標示可當沖的股票，今天買進的通常不能今天賣：從可賣量扣掉（flashOrderTotals 的今日買進成交）。
// - 查不到、待對帳、內容互相矛盾一律是 unknown，不猜；委託的信用條件不明時當成同一種（寧可少算）。
// - 這裡只算數字，不送單。

import { manualExitCheck } from '../../lib/conditional/exit-intent';
import { accountMatches } from '../../lib/flash-account';
import { flashOrderTotals, flashTotalsSince } from '../../lib/flash-order-totals';
import { isOddLot, ODD_LOT_MAX_SHARES, SHARES_PER_LOT } from '../../lib/odd-lot';
import { stockExitFor } from '../../lib/stock-exit-cond';
import type { TradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { Action, Trade } from '../../lib/types/order';
import type { Account, AccountedPosition } from '../../lib/types/portfolio';
import { remainingWorkingOrderQuantity } from '../../lib/working-order-quantity';
import type { TicketFields } from '../hooks/use-mobile-ticket';
import { accountKeyOf } from './account-format';

export interface TicketHolding {
    status: 'unknown' | 'none' | 'held';
    /** 現股、融資、融券、現沖先賣、多單、空單 */
    label: string;
    /** 了結方向；沒有持有或無法確認時 null */
    exit: Action | null;
    /** 以下股票為股、期權為口 */
    held: number;
    /** 同方向掛單已占用 */
    working: number;
    /** 今天買進、沒有標示可當沖，所以不算可賣 */
    locked: number;
    /** 現在可賣（可回補、可平） */
    room: number;
}

type HoldingFields = Pick<TicketFields, 'orderCond' | 'orderLot'>;

const STOCK_LABEL: Record<TicketFields['orderCond'], string> = { Cash: '現股', MarginTrading: '融資', ShortSelling: '融券' };
const blank = (status: 'unknown' | 'none', label: string): TicketHolding => ({ status, label, exit: null, held: 0, working: 0, locked: 0, room: 0 });
const signed = (rows: readonly AccountedPosition[]) => rows.reduce((s, p) => s + (p.direction === 'Sell' ? -p.quantity : p.quantity), 0);
const sharesOf = (t: Trade) => (isOddLot(t.order.order_lot) ? 1 : SHARES_PER_LOT);

/** 這檔在這個帳戶、這個信用條件（股票）下的持有與可平量 */
export function ticketHolding(contract: ContractInfo, account: Account, fields: HoldingFields, state: TradingState, nowMs = Date.now()): TicketHolding {
    const futures = account.account_type === 'F';
    const code = contract.target_code || contract.code;
    const label = futures ? '部位' : STOCK_LABEL[fields.orderCond];
    const unknown = blank('unknown', label);
    const rows = state.positions.filter(p => p.code === code && accountMatches(p.account, account));
    // 這個帳戶的持倉這一輪沒讀到，或有股數可能已經賣掉
    const reads = state.positionStatusByAccount ?? {};
    const read = reads[accountKeyOf(account)];
    if (read === 'error' || (!read && Object.keys(reads).length > 0) || rows.some(p => (p.doubtful ?? 0) > 0)) return unknown;
    const ask = { account, orderCode: code, quantity: 1 };

    if (futures) {
        const net = signed(rows);
        const exit: Action = net < 0 ? 'Buy' : 'Sell';
        const check = manualExitCheck({ ...ask, action: exit, octype: 'Auto' }, state, nowMs);
        if (check?.room === undefined) return unknown;
        if (net === 0) return blank('none', label);
        const held = Math.abs(net);
        return { status: 'held', label: net < 0 ? '空單' : '多單', exit, held, working: held - check.room, locked: 0, room: check.room };
    }

    const mine = (t: TradingState['trades'][number]) => accountMatches(t.account ?? t.order.account, account)
        && (t.contract.target_code || t.contract.code) === code;
    const condOf = (p: AccountedPosition) => ('cond' in p ? p.cond : undefined);
    const cashOnly: TradingState = {
        ...state,
        positions: state.positions.filter(p => !rows.includes(p) || !condOf(p) || condOf(p) === 'Cash'),
        trades: state.trades.filter(t => !mine(t) || !t.order.order_cond || t.order.order_cond === 'Cash'),
    };
    // 以股詢問：整股與零股賣單扣的是同一份庫存
    const sell = manualExitCheck({ ...ask, action: 'Sell', orderLot: 'IntradayOdd', orderCond: 'Cash' }, cashOnly, nowMs);
    if (!sell || sell.reason === 'unknown') return unknown;

    /** 沒有標示可當沖的股票：今天買進的部分不算 */
    const boughtToday = () => {
        if (contract.day_trade === 'Yes' || contract.day_trade === 'OnlyBuy') return 0;
        const filled = (odd: boolean) => flashOrderTotals(state.trades, t => mine(t) && isOddLot(t.order.order_lot) === odd
            && (!t.order.order_cond || t.order.order_cond === fields.orderCond), false, flashTotalsSince(true, nowMs)).buy.filled;
        return filled(false) * SHARES_PER_LOT + filled(true);
    };
    const long = (held: number, working: number): TicketHolding => {
        const locked = Math.min(held, boughtToday());
        return { status: 'held', label, exit: 'Sell', held, working, locked, room: Math.max(0, held - working - locked) };
    };

    if (fields.orderCond !== 'Cash') {
        const credit = rows.filter(p => condOf(p) === fields.orderCond);
        if (credit.length === 0) return blank('none', label);
        const held = credit.reduce((s, p) => s + p.quantity, 0);
        const way = stockExitFor(credit[0]!.direction, fields.orderCond, held);
        if (typeof way === 'string' || credit.some(p => p.direction !== credit[0]!.direction || !(p.quantity > 0))) return unknown;
        const working = Math.min(held, state.trades.filter(t => mine(t) && t.order.action === way.exit
            && (!t.order.order_cond || t.order.order_cond === fields.orderCond))
            .reduce((s, t) => s + remainingWorkingOrderQuantity(t) * sharesOf(t), 0));
        return way.exit === 'Sell' ? long(held, working)
            : { status: 'held', label, exit: 'Buy', held, working, locked: 0, room: held - working };
    }

    if (sell.room === undefined) return unknown; // 多空並存等無法判斷的列
    const net = signed(rows.filter(p => cashOnly.positions.includes(p)));
    if (net > 0) return long(net, net - sell.room);
    // 現沖先賣待回補：只看委託與成交回報
    const cover = manualExitCheck({ ...ask, action: 'Buy', orderLot: fields.orderLot, orderCond: 'Cash' }, cashOnly, nowMs);
    const room = (cover?.room ?? 0) * (isOddLot(fields.orderLot) ? 1 : SHARES_PER_LOT);
    if (room > 0) return { status: 'held', label: '現沖先賣', exit: 'Buy', held: Math.max(-net, room), working: 0, locked: 0, room };
    return net < 0 ? unknown : blank('none', label);
}

/** 面板目前的買賣方向是不是在了結這個部位（倉別選新倉、當沖，或勾了現股當沖先賣都不是） */
export function isExitSide(holding: TicketHolding, fields: Pick<TicketFields, 'action' | 'octype' | 'daytradeShort'>, isFutures: boolean): boolean {
    if (!fields.action || holding.exit !== fields.action) return false;
    return isFutures ? fields.octype === 'Auto' || fields.octype === 'Cover' : !(fields.action === 'Sell' && fields.daytradeShort);
}

export type ExitPart = 'all' | 'half';

/** 「全部／一半」要帶入的數量（張、股、口）；不能帶入時是原因。一半向下取整，最少 1 */
export function exitQuantity(holding: TicketHolding, part: ExitPart, isFutures: boolean, orderLot: TicketFields['orderLot'], max: number): number | string {
    if (holding.status !== 'held') return '持倉待確認';
    const odd = !isFutures && isOddLot(orderLot);
    const units = Math.floor(holding.room / (isFutures || odd ? 1 : SHARES_PER_LOT));
    if (units < 1) return holding.room > 0 ? '不足 1 張，請改用零股' : '目前沒有可了結的數量';
    const quantity = part === 'all' ? units : Math.max(1, Math.floor(units / 2));
    if (quantity > max) return odd ? `超過零股上限 ${ODD_LOT_MAX_SHARES} 股，整張請用整股` : '超過單筆上限';
    return quantity;
}
