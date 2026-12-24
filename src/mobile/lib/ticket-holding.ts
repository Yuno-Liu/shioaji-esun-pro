// src/mobile/lib/ticket-holding.ts — 下單面板的「這檔持有多少、現在可賣（可平）多少」與「全部／一半」數量
//
// - 可平量沿用 src/lib/conditional/exit-intent.ts 的 manualExitCheck（已扣同方向掛單與剛送出、還沒進委託清單的平倉）：
//   現股賣出、現沖先賣回補、期貨／選擇權都由它回答。同一檔同時有現股與信用時它不分開算，所以先只留現股的列與委託再問。
//   交給它的帳戶、代碼、現股列必須是真的：它會依現股持有量釋放記著的平倉，內容不對會放掉不該放的。
// - 它不處理信用部位：融資賣出、融券回補用 stockExitFor 的規則加 remainingWorkingOrderQuantity 扣掛單。
// - 今天才成交的部分不一定能今天了結，見 openedToday：確定不能的是 locked，資料看不出來的是 unsure。
//   兩者都不算進可賣量，畫面分開寫明。「今天」看成交時間，不看委託時間（fillsToday）：前一天晚上的預約單是今天才成交。
// - 台北 14:30 起的新委託是下一個交易日的，今天成交的到時可以了結：算進可賣量，另外寫明下一個交易日才能賣（nextDay）。
// - 期權同一商品多空並存（例如反向用新倉）時不能只看淨額：是 mixed，寫出兩邊口數，不給平倉數量。
// - 這個帳戶還沒讀完持倉與委託、查不到、待對帳、內容互相矛盾一律是 unknown，不猜；掛單的信用條件不明時當成同一種（寧可少算）。
// - 這裡只算數字，不送單。

import { manualExitCheck } from '../../lib/conditional/exit-intent';
import { taipeiParts } from '../../lib/conditional/session';
import { isWarrantContract } from '../../lib/contract-market';
import { getEsunOrderMeta } from '../../lib/esun/account-details';
import { accountMatches } from '../../lib/flash-account';
import { isOddLot, ODD_LOT_MAX_SHARES, SHARES_PER_LOT } from '../../lib/odd-lot';
import { stockExitFor } from '../../lib/stock-exit-cond';
import { stockDayStart } from '../../lib/stock-order-conditions';
import { positionRowsCurrent, positionRowsUnconfirmed, type TradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import type { AccountedTrade, Action, Trade } from '../../lib/types/order';
import type { Account, AccountedPosition } from '../../lib/types/portfolio';
import { remainingWorkingOrderQuantity } from '../../lib/working-order-quantity';
import type { TicketFields } from '../hooks/use-mobile-ticket';
import { accountKeyOf } from './account-format';
import { dealFillTs } from './order-fills';

export interface TicketHolding {
    /** mixed：期權多空並存，只有 sides 有意義 */
    status: 'unknown' | 'none' | 'held' | 'mixed';
    /** 現股、融資、融券、現沖先賣、多單、空單 */
    label: string;
    /** 了結方向；沒有持有或無法確認時 null */
    exit: Action | null;
    /** 以下股票為股、期權為口 */
    held: number;
    /** 同方向掛單已占用 */
    working: number;
    /** 今天才成交、確定今天不能這樣了結，所以不算可賣；原因是 lockedWhy */
    locked: number;
    lockedWhy: string;
    /** 可能是今天才成交、資料看不出今天能不能了結，也不算可賣 */
    unsure: number;
    /** 可賣量裡有今天買進的整股：帳戶要能當沖才賣得掉（這裡查不到帳戶資格） */
    dayTrade: boolean;
    /** 14:30 後：可賣量裡今天才成交的，下一個交易日才能了結 */
    nextDay: number;
    /** 14:30 後：可賣量裡可能是今天才成交的 */
    nextDayUnsure: number;
    /** 現在可賣（可回補、可平） */
    room: number;
    /** 多空並存時兩邊的口數 */
    sides?: { long: number; short: number };
}

type HoldingFields = Pick<TicketFields, 'orderCond' | 'orderLot'>;

const STOCK_LABEL: Record<TicketFields['orderCond'], string> = { Cash: '現股', MarginTrading: '融資', ShortSelling: '融券' };
const PLAIN = { locked: 0, lockedWhy: '', unsure: 0, dayTrade: false, nextDay: 0, nextDayUnsure: 0 } as const;
const blank = (status: 'unknown' | 'none', label: string): TicketHolding => ({ ...PLAIN, status, label, exit: null, held: 0, working: 0, room: 0 });
const signed = (rows: readonly AccountedPosition[]) => rows.reduce((s, p) => s + (p.direction === 'Sell' ? -p.quantity : p.quantity), 0);
const sharesOf = (t: Trade) => (isOddLot(t.order.order_lot) ? 1 : SHARES_PER_LOT);
const positive = (n: unknown) => (typeof n === 'number' && n > 0 ? n : 0);

/** 今天成交的股數，與不知道是不是今天成交的股數 */
interface TodayFills { today: number; unknown: number }
const addFills = (...fills: TodayFills[]): TodayFills => fills.reduce((s, f) => ({ today: s.today + f.today, unknown: s.unknown + f.unknown }), { today: 0, unknown: 0 });

/** 台北 14:30 起開始收下一個交易日的預約單（與 lib/order-op-report.ts 的換日相同） */
const NEXT_DAY_ORDERS_FROM = 14 * 60 + 30;
function ordersAreNextDay(nowMs: number): boolean {
    const { h, mi } = taipeiParts(nowMs);
    return h * 60 + mi >= NEXT_DAY_ORDERS_FROM;
}

/**
 * 一筆股票委託的成交有多少是今天的。今天下的單只可能今天成交；之前下的看每筆的成交時間。
 * 券商沒給成交時間的（玉山的彙總成交填的是委託時間）看玉山的交易日 workDate；也沒有就是不知道。
 */
function fillsToday(t: AccountedTrade, nowMs: number): TodayFills {
    const since = stockDayStart(nowMs);
    const deals = t.status.deals ?? [];
    const total = Math.max(positive(t.status.deal_quantity), deals.reduce((s, d) => s + positive(d.quantity), 0));
    const lot = sharesOf(t);
    if (positive(t.status.order_ts) >= since) return { today: total * lot, unknown: 0 };
    const timed = (today: boolean) => deals.reduce((s, d) => {
        const ts = dealFillTs(t, d);
        return ts > 0 && (ts >= since) === today ? s + positive(d.quantity) : s;
    }, 0);
    const today = timed(true);
    const untimed = total - today - timed(false);
    const workDate = getEsunOrderMeta(t.account ?? t.order.account, t.order.id)?.workDate;
    const p = taipeiParts(nowMs);
    const date = `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    if (workDate === date) return { today: (today + untimed) * lot, unknown: 0 };
    return { today: today * lot, unknown: workDate && workDate < date ? 0 : untimed * lot };
}

/** 這檔在這個帳戶、這個信用條件（股票）下的持有與可平量 */
export function ticketHolding(contract: ContractInfo, account: Account, fields: HoldingFields, state: TradingState, nowMs = Date.now()): TicketHolding {
    const futures = account.account_type === 'F';
    const code = contract.target_code || contract.code;
    const label = futures ? '部位' : STOCK_LABEL[fields.orderCond];
    const unknown = blank('unknown', label);
    const rows = state.positions.filter(p => p.code === code && accountMatches(p.account, account));
    // 每個帳戶先讀持倉、再讀委託：整輪讀完（loading 結束）而且這個帳戶是 ready 才能用
    if (state.loading || state.positionStatusByAccount?.[accountKeyOf(account)] !== 'ready') return unknown;
    // 持倉是別的環境留下的、讀的時候還不知道環境，或有股數可能已經賣掉
    if (!positionRowsCurrent(account) || positionRowsUnconfirmed(account) || rows.some(p => (p.doubtful ?? 0) > 0)) return unknown;
    const ask = { account, orderCode: code, quantity: 1 };

    if (futures) {
        const net = signed(rows);
        const exit: Action = net < 0 ? 'Buy' : 'Sell';
        const check = manualExitCheck({ ...ask, action: exit, octype: 'Auto' }, state, nowMs);
        if (check?.room === undefined) return unknown;
        const side = (direction: Action) => rows.reduce((s, p) => s + (p.direction === direction && p.quantity > 0 ? p.quantity : 0), 0);
        const sides = { long: side('Buy'), short: side('Sell') };
        if (sides.long > 0 && sides.short > 0) return { ...blank('none', label), status: 'mixed', sides };
        if (net === 0) return blank('none', label);
        const held = Math.abs(net);
        return { ...PLAIN, status: 'held', label: net < 0 ? '空單' : '多單', exit, held, working: held - check.room, room: check.room };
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

    const nextDay = ordersAreNextDay(nowMs);
    /** 今天的成交股數；cond 是 null 時只算沒寫信用條件的整股（零股只有現股） */
    const filled = (side: Action, cond: TicketFields['orderCond'] | null, odd = false) => addFills(...state.trades.filter(t => mine(t)
        && t.order.action === side && isOddLot(t.order.order_lot) === odd && (t.order.order_cond || (odd ? 'Cash' : null)) === cond)
        .map(t => fillsToday(t, nowMs)));
    /**
     * 今天才成交的部分今天能不能了結：
     * - 融資買進、融券賣出：當天要用相反的信用條件沖銷，不能融資賣出、融券買進。
     * - 權證：當日先買後賣（兩筆現股）不受影響（docs/qa/warrant-rules.md）。
     * - 現股：當沖只限標示可當沖的整股，零股買進與零股賣單都不行；合約沒給標示時不知道能不能。
     * 當天已經有反方向成交時，剩下的可能是今天的也可能是原有的；沒寫信用條件的成交也不知道算哪一種；
     * 不知道成交時間的不知道是不是今天的：都是看不出來。
     */
    const openedToday = (): Pick<TicketHolding, 'lockedWhy' | 'dayTrade'> & { sure: number; maybe: number } => {
        const unmarked = filled(fields.orderCond === 'ShortSelling' ? 'Sell' : 'Buy', null);
        const vague = unmarked.today + unmarked.unknown;
        const netted = (opened: TodayFills, offset: TodayFills, lockedWhy: string) => {
            const either = Math.min(opened.today, offset.today + offset.unknown);
            return { sure: opened.today - either, maybe: either + opened.unknown + vague, lockedWhy, dayTrade: false };
        };
        if (fields.orderCond === 'MarginTrading') return netted(filled('Buy', 'MarginTrading'), addFills(filled('Sell', 'ShortSelling'), filled('Sell', null)), '當天不能融資賣出');
        if (fields.orderCond === 'ShortSelling') return netted(filled('Sell', 'ShortSelling'), addFills(filled('Buy', 'MarginTrading'), filled('Buy', null)), '當天不能融券買進');
        const whole = filled('Buy', 'Cash');
        const odd = filled('Buy', 'Cash', true);
        const sold = addFills(filled('Sell', 'Cash'), filled('Sell', null));
        if (nextDay) return netted(addFills(whole, odd), addFills(sold, filled('Sell', 'Cash', true)), '');
        if (isWarrantContract(contract)) return { sure: 0, maybe: 0, lockedWhy: '', dayTrade: false };
        const unknown = whole.unknown + odd.unknown;
        if (contract.day_trade === 'No') return { sure: whole.today + odd.today, maybe: unknown + vague, lockedWhy: '這檔不能當沖', dayTrade: false };
        if (contract.day_trade !== 'Yes' && contract.day_trade !== 'OnlyBuy') return { sure: odd.today, maybe: whole.today + unknown + vague, lockedWhy: '零股不能當沖', dayTrade: false };
        if (!isOddLot(fields.orderLot)) return { sure: odd.today, maybe: unknown + unmarked.unknown, lockedWhy: '零股不能當沖', dayTrade: whole.today + unmarked.today > 0 };
        const left = netted(whole, sold, '零股不能當沖');
        return { ...left, sure: left.sure + odd.today, maybe: left.maybe + odd.unknown };
    };
    const close = (exit: Action, held: number, working: number): TicketHolding => {
        const { sure, maybe, lockedWhy, dayTrade } = openedToday();
        const locked = Math.min(held, sure);
        const unsure = Math.min(held - locked, maybe);
        const base = { ...PLAIN, status: 'held' as const, label, exit, held, working };
        if (nextDay) {
            const room = Math.max(0, held - working);
            const today = Math.min(locked, room);
            return { ...base, nextDay: today, nextDayUnsure: Math.min(unsure, room - today), room };
        }
        return { ...base, locked, lockedWhy, unsure, dayTrade, room: Math.max(0, held - working - locked - unsure) };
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
        return close(way.exit, held, working);
    }

    if (sell.room === undefined) return unknown; // 多空並存等無法判斷的列
    const net = signed(rows.filter(p => cashOnly.positions.includes(p)));
    if (net > 0) return close('Sell', net, net - sell.room);
    // 現沖先賣待回補：只看委託與成交回報
    const cover = manualExitCheck({ ...ask, action: 'Buy', orderLot: fields.orderLot, orderCond: 'Cash' }, cashOnly, nowMs);
    const room = (cover?.room ?? 0) * (isOddLot(fields.orderLot) ? 1 : SHARES_PER_LOT);
    if (room > 0) return { ...PLAIN, status: 'held', label: '現沖先賣', exit: 'Buy', held: Math.max(-net, room), working: 0, room };
    return net < 0 ? unknown : blank('none', label);
}

/** 面板目前的買賣方向是不是在了結這個部位（倉別選新倉、當沖，或勾了現股當沖先賣都不是） */
export function isExitSide(holding: TicketHolding, fields: Pick<TicketFields, 'action' | 'octype' | 'daytradeShort'>, isFutures: boolean): boolean {
    if (!fields.action || holding.exit !== fields.action) return false;
    return isFutures ? fields.octype === 'Auto' || fields.octype === 'Cover' : !(fields.action === 'Sell' && fields.daytradeShort);
}

export const MIXED_TEXT = '多空並存，請到持倉頁分別平倉';

export type ExitPart = 'all' | 'half';

/** 「全部／一半」要帶入的數量（張、股、口）；不能帶入時是原因。一半向下取整，最少 1 */
export function exitQuantity(holding: TicketHolding, part: ExitPart, isFutures: boolean, orderLot: TicketFields['orderLot'], max: number): number | string {
    if (holding.status === 'mixed') return MIXED_TEXT;
    if (holding.status !== 'held') return '持倉待確認';
    const odd = !isFutures && isOddLot(orderLot);
    const units = Math.floor(holding.room / (isFutures || odd ? 1 : SHARES_PER_LOT));
    if (units < 1) return holding.room > 0 ? '不足 1 張，請改用零股' : holding.unsure > 0 ? '可賣數量無法確認，請自己填數量' : '目前沒有可了結的數量';
    const quantity = part === 'all' ? units : Math.max(1, Math.floor(units / 2));
    if (quantity > max) return odd ? `超過零股上限 ${ODD_LOT_MAX_SHARES} 股，整張請用整股` : '超過單筆上限';
    return quantity;
}
