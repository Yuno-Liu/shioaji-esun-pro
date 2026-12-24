// src/mobile/lib/deriv-prices.ts — 股期、權證清單的行情判斷與計算（純函式）
//
// 快照不一定是今天的：沒有成交的商品，伺服器會回上一次成交的價格；收盤後有些資料的時間是當天 00:00:01。所以不只看一個欄位：
// - 有成交＝成交量大於 0、價格大於 0，而且時間落在那個商品的某個時段（lib/deriv-sessions）。開盤前半小時的可能是試撮價，不算。
//   台積電等少數股票期貨有夜盤：17:25 到隔天 05:00 的成交是那個夜盤的，day 仍是夜盤開始的那一天。
// - 時間不可能是真的成交時間（比開盤早、比查詢時間還晚），但是當天收盤後才查的：是當天的結果，只是沒有真正的時間，畫面不寫時間。
//   有夜盤的，夜盤開始後才查的分不出是哪個時段，不算。
// - 一個畫面只用一天（日盤加上接著的夜盤）：取有成交的最新一天。再前一個夜盤的也顯示，但畫面要寫明；其他天的不顯示價格。

import { marketTime } from '../../lib/display-book';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import { beforeOpen, daySession, hasNight, inSession, lastSession, previousWeekday } from './deriv-sessions';
import { taipeiDate } from './futures-lists';
import { taipeiClock } from './taipei-clock';

export interface Trade {
    /** 那個時段開始的日期 YYYY-MM-DD；夜盤過了午夜仍是前一天 */
    day: string;
    /** 夜盤的成交 */
    night: boolean;
    /** HH:MM；不知道真正的時間時 null */
    time: string | null;
    price: number;
    /** 漲跌；推不出來時 null */
    change: number | null;
    pct: number | null;
    volume: number;
}

/** 一檔的行情：waiting 還沒查到、missing 回覆裡沒有這一檔、none 沒有可以顯示的成交、unsure 看不出是哪一天的、trade 有成交 */
export type PriceView = { kind: 'waiting' | 'missing' | 'none' | 'unsure' } | { kind: 'trade'; trade: Trade };

const CLOCK_SLACK_MS = 5 * 60_000;
/** 沒有真正時間的資料，至少過了這個時刻才查的才算當天收盤的結果 */
const DAY_RESULT = 'T13:45:00';

type Stamp = Pick<Trade, 'day' | 'night' | 'time'>;

/** 快照屬於哪個時段；看不出來時 null。asked＝查詢送出的時間 */
export function snapshotStamp(c: ContractInfo, s: Snapshot, asked: number): Stamp | null {
    const at = marketTime(s.datetime);
    if (!Number.isFinite(at)) return null;
    const day = taipeiDate(at);
    // 比查詢時間還晚的時刻不是真的成交時間（手機的時鐘可能差幾分鐘）
    if (at <= asked + CLOCK_SLACK_MS) {
        if (beforeOpen(c, at)) return null;
        const session = lastSession(c, at);
        // 00:00:01 是沒有時間的意思，不是夜盤成交
        const inside = session.night ? at <= session.end + CLOCK_SLACK_MS && at > marketTime(`${day}T00:00:01`) : session.day === day;
        if (inside) return { day: session.day, night: session.night, time: taipeiClock(at).slice(0, 5) };
    }
    const own = daySession(c, at);
    if (!own || !(Number(s.total_volume) > 0) || asked < Math.max(own.end, marketTime(day + DAY_RESULT))) return null;
    return hasNight(c) && lastSession(c, asked).start !== own.start ? null : { day, night: false, time: null };
}

export function tradeOf(c: ContractInfo, s: Snapshot, asked: number): Trade | null {
    const stamp = snapshotStamp(c, s, asked);
    const price = Number(s.close);
    const volume = Number(s.total_volume);
    if (!stamp || !(price > 0) || !Number.isFinite(price) || !(volume > 0)) return null;
    const diff = Number(s.change_price);
    const reference = price - diff;
    const known = Number.isFinite(diff) && reference > 0;
    return { ...stamp, price, volume, change: known ? diff : null, pct: known ? (diff / reference) * 100 : null };
}

export interface Answer {
    /** null＝回覆裡沒有這一檔 */
    snapshot: Snapshot | null;
    /** 查詢送出的時間 */
    asked: number;
}

/** 這些答案裡，有成交的最新一天；都沒有時 null */
export function newestTradeDay(items: readonly { contract: ContractInfo; answer: Answer | undefined }[]): string | null {
    let day: string | null = null;
    for (const { contract, answer } of items) {
        const trade = answer?.snapshot && tradeOf(contract, answer.snapshot, answer.asked);
        if (trade && (day === null || trade.day > day)) day = trade.day;
    }
    return day;
}

/** day 這一天的（含接著的夜盤），或前一個夜盤的（trade.day 不等於 day，畫面要寫明） */
export function priceView(contract: ContractInfo, answer: Answer | undefined, day: string | null): PriceView {
    if (!answer) return { kind: 'waiting' };
    if (!answer.snapshot) return { kind: 'missing' };
    const trade = tradeOf(contract, answer.snapshot, answer.asked);
    if (trade) return trade.day === day || (trade.night && day !== null && trade.day === previousWeekday(day)) ? { kind: 'trade', trade } : { kind: 'none' };
    const unsure = Number(answer.snapshot.close) > 0 && Number(answer.snapshot.total_volume) > 0 && !snapshotStamp(contract, answer.snapshot, answer.asked);
    return { kind: unsure ? 'unsure' : 'none' };
}

/** 造市的發行商在開盤後這麼久以內可能還沒報價，那時的五檔可能是前一天留下的 */
const QUOTE_START_MS = 5 * 60_000;

/**
 * 買賣價差 %：（賣一 − 買一）÷ 賣一＝以賣一買進後馬上用買一賣掉會少的比例。
 * 五檔比最後成交的時間新，所以看什麼時候查的，不看成交日期：今天沒有成交的權證也有。
 * 只算交易時間內查到的：收盤後剩下的掛單不是發行商平常的報價。day（畫面上的那一天）要是今天，否則可能是假日。
 */
export function bidAskSpread(contract: ContractInfo, answer: Answer | undefined, day: string | null): number | 'no-bid' | 'no-ask' | null {
    const s = answer?.snapshot;
    if (!s || day !== taipeiDate(answer.asked) || !inSession(contract, answer.asked)) return null;
    if (answer.asked < lastSession(contract, answer.asked).start + QUOTE_START_MS && snapshotStamp(contract, s, answer.asked)?.day !== day) return null;
    const bid = Number(s.buy_price);
    const ask = Number(s.sell_price);
    if (bid > 0 && ask > 0) return ask >= bid ? ((ask - bid) / ask) * 100 : null;
    return bid > 0 ? 'no-ask' : ask > 0 ? 'no-bid' : null;
}

// ---- 權證 ----

/** 到期還有幾天（台北日期相減） */
export const daysLeft = (expiry: string, today: string): number => Math.round((Date.parse(expiry) - Date.parse(today)) / 86_400_000);

/** 價內外 %（除以股價）：正＝價內、負＝價外 */
export const moneyness = (w: { put: boolean; strike: number }, spot: number): number => ((w.put ? w.strike - spot : spot - w.strike) / spot) * 100;
export function moneynessText(pct: number): string {
    const abs = Math.abs(pct).toFixed(1);
    return abs === '0.0' ? '價平' : `${pct > 0 ? '價內' : '價外'} ${abs}%`;
}

export const EXPIRY_OPTIONS = [
    { value: '30+', label: '30 天以上' },
    { value: '30-90', label: '30–90 天' },
    { value: '90-180', label: '90–180 天' },
    { value: '180+', label: '超過 180 天' },
    { value: 'all', label: '全部' },
] as const;
export const MONEY_OPTIONS = [
    { value: '5', label: '±5%' },
    { value: '15', label: '±15%' },
    { value: '30', label: '±30%' },
    { value: 'all', label: '全部' },
] as const;
export const SORT_OPTIONS = [
    { value: 'money', label: '價內外（接近股價在前）' },
    { value: 'volume', label: '成交量（多到少）' },
    { value: 'expiry', label: '到期（近到遠）' },
] as const;
export type ExpiryFilter = (typeof EXPIRY_OPTIONS)[number]['value'];
export type MoneyFilter = (typeof MONEY_OPTIONS)[number]['value'];
export type WarrantSort = (typeof SORT_OPTIONS)[number]['value'];
export interface WarrantFilter { put: boolean; expiry: ExpiryFilter; money: MoneyFilter }
export const DEFAULT_WARRANT_FILTER: WarrantFilter = { put: false, expiry: '30+', money: '15' };

const EXPIRY_RANGE: Record<ExpiryFilter, (days: number) => boolean> = {
    '30+': d => d >= 30,
    '30-90': d => d >= 30 && d <= 90,
    '90-180': d => d > 90 && d <= 180,
    '180+': d => d > 180,
    all: () => true,
};

interface WarrantLike { code: string; put: boolean; strike: number; expiry: string; lastDay: string }

/** spot 不知道時不看價內外。最後交易日已過的不列 */
export function filterWarrants<T extends WarrantLike>(rows: readonly T[], f: WarrantFilter, spot: number | null, today: string): T[] {
    const near = f.money === 'all' || spot === null ? Infinity : Number(f.money);
    return rows.filter(w => w.put === f.put && w.lastDay >= today && EXPIRY_RANGE[f.expiry](daysLeft(w.expiry, today))
        && (near === Infinity || Math.abs(moneyness(w, spot!)) <= near + 1e-9));
}

/** 同值時依接近股價、到期、代碼。volumes 沒有的當 0 */
export function sortWarrants<T extends WarrantLike>(rows: readonly T[], sort: WarrantSort, spot: number | null, volumes: ReadonlyMap<string, number>): T[] {
    const gap = new Map(rows.map(w => [w.code, spot === null ? 0 : Math.abs(w.strike - spot)]));
    const byExpiry = (a: T, b: T) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0);
    const byGap = (a: T, b: T) => gap.get(a.code)! - gap.get(b.code)!;
    const byVolume = (a: T, b: T) => (volumes.get(b.code) ?? 0) - (volumes.get(a.code) ?? 0);
    const byCode = (a: T, b: T) => (a.code < b.code ? -1 : 1);
    return [...rows].sort((a, b) => (sort === 'volume' && byVolume(a, b)) || (sort === 'expiry' && byExpiry(a, b)) || byGap(a, b) || byExpiry(a, b) || byCode(a, b));
}
