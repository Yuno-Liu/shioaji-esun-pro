// src/mobile/lib/day-pnl.ts — 今日損益（估）：純計算，不讀網路
//
// 一筆＝同帳戶＋代碼＋信用條件；空方的數量是負數：
//   今日損益 ＝ 現價 × 現在數量 − 參考價 × 昨日數量 ＋ 今日賣出金額 − 今日買進金額
//   現價用持倉列的 last_price（每筆成交與每次讀持倉都會更新）；行情 store 的最後一筆只用來推參考價，訂閱中斷過的可能是舊的。
//   昨日數量 ＝ 現在數量 − 今日買進 ＋ 今日賣出（期權再乘契約乘數）
// 等於「昨天就有的部位今天漲跌多少」加「今天買賣的部分賺賠多少」。未扣手續費、稅與利息。
//
// 「今天」：股票是 09:00 開盤起的當天；期權是交易日，從前一個平日 15:00（夜盤）起算。
// 資料不夠就回 null＋原因，不猜：參考價不是今天的、今天還沒成交、委託還沒讀到、成交明細不完整、
// 推算的昨日數量和券商的昨餘對不上、持倉待對帳、選擇權夜盤（沒有參考價）、交易時段不同的期貨。
// 算得出來但有不確定的地方時，note 寫出原因。除權息日交易所的參考價已扣掉股利，這裡不含股利（沒有資料可以判斷是不是除權息日）。

import { isOldFrame } from '../../lib/book-continuity';
import { marketTime } from '../../lib/display-book';
import { isStockFuture } from '../../lib/flash-link';
import { FUTURES_HOURS, futuresHours } from '../../lib/futures-hours';
import { quoteReference } from '../../lib/limit-state';
import { isOddLot, SHARES_PER_LOT } from '../../lib/odd-lot';
import type { ContractInfo } from '../../lib/types/contract';
import type { SseTick } from '../../lib/types/market';
import type { AccountedTrade } from '../../lib/types/order';
import type { Account, AccountedPosition } from '../../lib/types/portfolio';
import { contractMultiplier } from '../../lib/utils/contract-cost';
import { dealMs, fillKey, taipeiYmd } from './position-pnl';
import { isStockPosition } from './position-text';

export const DAY_PNL_TEXT = {
    label: '今日損益（估）',
    basis: '今天的漲跌加今天買賣的部分；未扣手續費與稅，除權息日不含股利',
    orders: '委託與成交還沒讀到',
    reconcile: '持倉待對帳',
    contract: '商品資料還沒載入',
    notOpen: '今天還沒開盤',
    noTrade: '今天還沒有成交',
    noPrice: '沒有現價',
    reference: '沒有今天的參考價',
    deals: '成交明細不完整',
    mismatch: '昨日數量和今天的成交對不上',
    optionNight: '選擇權夜盤沒有參考價',
    session: '這個商品的交易時段不同，暫不計算',
    merged: '同一商品有多列，併入合計',
    priceTime: '現價可能不是今天的成交',
    yesterday: '昨日數量由今天的成交推算',
    night: '昨日口數由成交紀錄推算，夜盤成交可能沒有列入',
    soldOut: '含今天已全部平倉的部位',
} as const;

/** 同一筆有多個附註時的分隔 */
const NOTE_SEP = '；';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** 台北當天某時刻的毫秒（offset：分鐘） */
const taipeiAt = (now: number, minutes: number): number => Math.floor((now + 8 * HOUR) / DAY) * DAY - 8 * HOUR + minutes * 60_000;
const weekday = (ms: number): number => new Date(ms + 8 * HOUR).getUTCDay();

/** 期權這個交易日的開始：最近一個平日的 15:00（國定假日不知道，照平日算；那時沒有新成交，會顯示還沒有成交） */
export function futuresDayStart(now: number): number {
    let t = taipeiAt(now, 15 * 60);
    while (t > now || weekday(t) % 6 === 0) t -= DAY;
    return t;
}

interface Fills {
    account: Pick<Account, 'broker_id' | 'account_id' | 'account_type'>;
    code: string;
    futures: boolean;
    buy: number;
    sell: number;
    /** 金額＝價格 × 數量（期權未乘契約乘數） */
    buyAmount: number;
    sellAmount: number;
    /** 有成交沒有明細或明細不完整 */
    incomplete: boolean;
}

/** 今天的成交，依帳戶＋代碼＋信用條件加總（股票以股計） */
export function dayFills(trades: readonly AccountedTrade[], now: number): Map<string, Fills> {
    const stockFrom = taipeiAt(now, 0);
    const futuresFrom = futuresDayStart(now);
    const out = new Map<string, Fills>();
    for (const t of trades) {
        const o = t.order;
        const account = t.account ?? o.account;
        if (!account || (account.account_type !== 'S' && account.account_type !== 'F') || (o.action !== 'Buy' && o.action !== 'Sell')) continue;
        const deals = t.status?.deals ?? [];
        const dealt = Number(t.status?.deal_quantity) || 0;
        if (deals.length === 0 && dealt === 0) continue;
        const futures = account.account_type === 'F';
        const code = t.contract.target_code || t.contract.code;
        const key = fillKey(account, code, futures ? null : o.order_cond);
        const e = out.get(key) ?? { account: account as Fills['account'], code, futures, buy: 0, sell: 0, buyAmount: 0, sellAmount: 0, incomplete: false };
        out.set(key, e);
        const unit = futures || isOddLot(o.order_lot) ? 1 : SHARES_PER_LOT;
        let listed = 0;
        for (const d of deals) {
            // 期權要用時刻分夜盤屬於哪一天，沒有時間就不能算
            if (!(d.quantity > 0) || !(d.price > 0) || (futures && !d.ts)) { e.incomplete = true; continue; }
            listed += d.quantity;
            if (d.ts && dealMs(d.ts) < (futures ? futuresFrom : stockFrom)) continue;
            if (o.action === 'Buy') { e.buy += d.quantity * unit; e.buyAmount += d.quantity * unit * d.price; }
            else { e.sell += d.quantity * unit; e.sellAmount += d.quantity * unit * d.price; }
        }
        if (listed !== dealt) e.incomplete = true;
    }
    return out;
}

type LastTick = Pick<SseTick, 'close' | 'price_chg' | 'date' | 'time'> & { simtrade?: boolean };

export interface DayPnlContext {
    now: number;
    /** dayFills 的結果；委託還沒讀成功時傳 null */
    fills: ReadonlyMap<string, Fills> | null;
    /** 券商的昨餘不可信（永豐模擬環境的單位問題） */
    ydUncertain: (account: Account | undefined) => boolean;
    contractOf: (code: string) => ContractInfo | undefined;
    /** 最後一筆成交（lib/stream getQuote 的 tick） */
    tickOf: (code: string) => LastTick | undefined;
}

export interface DayPnl {
    /** null＝算不出來，原因在 note */
    value: number | null;
    note: string | null;
}

export interface DayPnlItem extends DayPnl {
    account: Pick<Account, 'broker_id' | 'account_id' | 'account_type'> | undefined;
    code: string;
    futures: boolean;
    /** 目前的持倉列；空的＝今天已全部平倉 */
    rows: readonly AccountedPosition[];
}

const unknown = (note: string): DayPnl => ({ value: null, note });

const tickMs = (tick: LastTick | undefined): number => (tick && !tick.simtrade ? marketTime(tick.date, tick.time) : NaN);
const dayStart = (futures: boolean, now: number): number => (futures ? futuresDayStart(now) : taipeiAt(now, 9 * 60));

/** 今天的參考價；算不出來回原因 */
function reference(c: ContractInfo, futures: boolean, tick: LastTick | undefined, now: number): number | string {
    const minute = Math.floor((now - taipeiAt(now, 0)) / 60_000);
    if (futures) {
        if (c.security_type === 'OPT' && (minute < 8 * 60 + 45 || minute >= 15 * 60)) return DAY_PNL_TEXT.optionNight;
        if (c.security_type !== 'OPT' && !isStockFuture(c) && futuresHours(c).dayClose !== FUTURES_HOURS.FUT.dayClose) return DAY_PNL_TEXT.session;
    } else if (minute < 9 * 60) return DAY_PNL_TEXT.notOpen;
    const from = dayStart(futures, now);
    const at = tickMs(tick);
    if (at < from) return DAY_PNL_TEXT.noTrade;
    const own = at >= from ? quoteReference(tick, undefined) : undefined;
    if (own !== undefined) return own;
    // 商品資料的參考價：要是今天產出的；期貨收盤後會換成下一個交易日的，只在日盤採用
    const today = (c.update_date ?? '').replace(/\D/g, '').slice(0, 8) === taipeiYmd(now).replace(/\D/g, '');
    if (!today || !(c.reference > 0) || (futures && (minute < 8 * 60 + 45 || minute > 13 * 60 + 45))) {
        return DAY_PNL_TEXT.reference;
    }
    return c.reference;
}

/** 現價；算不出來回 null。today：今天收到過成交 */
function currentPrice(row: AccountedPosition, tick: LastTick | undefined, today: boolean): number | null {
    if (!(row.last_price > 0)) return null;
    if (row.last_price !== row.price) return row.last_price;
    // 券商沒有市價時會填均價（玉山）：和均價一樣時，要有今天、訂閱沒中斷過的成交才算數
    const close = today && !isOldFrame(tick as SseTick) ? Number(tick!.close) : 0;
    return close > 0 ? close : null;
}

function compute(rows: readonly AccountedPosition[], fills: Fills | undefined, futures: boolean, account: Account | undefined, cond: string, code: string, ctx: DayPnlContext): DayPnl {
    if (!ctx.fills) return unknown(DAY_PNL_TEXT.orders);
    if (rows.some(p => p.reconcileReason || p.doubtful)) return unknown(DAY_PNL_TEXT.reconcile);
    if (fills?.incomplete) return unknown(DAY_PNL_TEXT.deals);
    const signed = (p: AccountedPosition, q: number) => (p.direction === 'Sell' ? -q : q);
    const now = rows.reduce((s, p) => s + signed(p, p.quantity), 0);
    const before = now - (fills?.buy ?? 0) + (fills?.sell ?? 0);
    const cash = (fills?.sellAmount ?? 0) - (fills?.buyAmount ?? 0);
    const notes: string[] = [];
    if (!futures) {
        // 現股與融資不會有隔夜空單，融券不會有隔夜多單：推出來就是少了成交或有其他異動
        if (cond === 'ShortSelling' ? before > 0 : before < 0) return unknown(DAY_PNL_TEXT.mismatch);
        const yd = rows.reduce((s, p) => s + (isStockPosition(p) ? p.yd_quantity : NaN), 0);
        if (rows.length === 0 || ctx.ydUncertain(account) || !Number.isFinite(yd)) notes.push(DAY_PNL_TEXT.yesterday);
        else {
            // 昨餘有的券商會隨今天的賣出減少
            const own = Math.abs(before);
            const closed = cond === 'ShortSelling' ? fills?.buy ?? 0 : fills?.sell ?? 0;
            if (![own, Math.min(own, Math.abs(now)), Math.max(0, own - closed)].includes(Math.abs(yd))) return unknown(DAY_PNL_TEXT.mismatch);
        }
    }
    const contract = ctx.contractOf(code);
    if (!contract && (futures || before !== 0)) return unknown(DAY_PNL_TEXT.contract);
    let value = cash;
    const tick = ctx.tickOf(code);
    if (before !== 0) {
        const ref = reference(contract!, futures, tick, ctx.now);
        if (typeof ref === 'string') return unknown(ref);
        value -= ref * before;
    }
    if (now !== 0) {
        const today = tickMs(tick) >= dayStart(futures, ctx.now);
        const last = currentPrice(rows[0]!, tick, today);
        if (last === null) return unknown(DAY_PNL_TEXT.noPrice);
        if (!today) notes.push(DAY_PNL_TEXT.priceTime);
        value += last * now;
    }
    if (futures) {
        value *= contractMultiplier(contract!);
        notes.push(DAY_PNL_TEXT.night);
    }
    return Number.isFinite(value) ? { value, note: notes.length ? notes.join(NOTE_SEP) : null } : unknown(DAY_PNL_TEXT.deals);
}

/** 每一筆（同帳戶＋代碼＋信用條件）的今日損益，含今天已全部平倉的 */
export function dayPnlItems(positions: readonly AccountedPosition[], ctx: DayPnlContext): DayPnlItem[] {
    const groups = new Map<string, AccountedPosition[]>();
    for (const p of positions) {
        const key = fillKey(p.account, p.code, isStockPosition(p) ? p.cond : null);
        const rows = groups.get(key);
        if (rows) rows.push(p);
        else groups.set(key, [p]);
    }
    const items: DayPnlItem[] = [...groups].map(([key, rows]) => {
        const p = rows[0]!;
        const futures = !isStockPosition(p);
        return { account: p.account, code: p.code, futures, rows, ...compute(rows, ctx.fills?.get(key), futures, p.account, isStockPosition(p) ? p.cond || 'Cash' : '', p.code, ctx) };
    });
    for (const [key, f] of ctx.fills ?? []) {
        if (groups.has(key) || (f.buy === 0 && f.sell === 0 && !f.incomplete)) continue;
        items.push({ account: f.account, code: f.code, futures: f.futures, rows: [], ...compute([], f, f.futures, undefined, key.split('|')[3]!, f.code, ctx) });
    }
    return items;
}

/** 一列要顯示的：同一筆分成多列時不拆，只寫併入合計 */
export function rowDayPnl(item: DayPnlItem | undefined): DayPnl {
    if (!item) return unknown(DAY_PNL_TEXT.orders);
    return item.value !== null && item.rows.length > 1 ? unknown(DAY_PNL_TEXT.merged) : { value: item.value, note: item.note };
}

export interface DayPnlTotal {
    /** 全部算不出來（或沒有任何一筆）時是 null */
    value: number | null;
    /** 算不出來、沒有計入的筆數 */
    unknown: number;
    /** 有計入今天已全部平倉的部位 */
    soldOut: boolean;
    /** 有計入、但附了註（不確定）的筆數，與不重複的附註 */
    noted: number;
    notes: readonly string[];
}

export function dayPnlTotal(items: readonly DayPnlItem[]): DayPnlTotal {
    const known = items.filter(i => i.value !== null);
    const noted = known.filter(i => i.note !== null);
    return {
        value: known.length ? known.reduce((s, i) => s + i.value!, 0) : null,
        unknown: items.length - known.length,
        soldOut: known.some(i => i.rows.length === 0),
        noted: noted.length,
        notes: [...new Set(noted.flatMap(i => i.note!.split(NOTE_SEP)))],
    };
}
