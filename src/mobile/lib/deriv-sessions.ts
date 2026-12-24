// src/mobile/lib/deriv-sessions.ts — 「股期・權證」面板的交易時段：股票、權證 09:00–13:30，股票與 ETF 期貨依 lib/futures-hours
//
// lib/limit-state 的 lastOpen 把股票期貨都當成沒有夜盤，但台積電、聯電、元大台灣50 等少數幾種有（17:25 到隔天 05:00），
// 所以面板的「現在有沒有在交易」「這一筆是哪個時段的」都看這裡，到價提醒（lib/price-alert-rules）遇到這幾種期貨時也是。國定假日不知道，照平日算。

import { lastDayTo1330, taipeiInstant, taipeiParts } from '../../lib/conditional/session';
import type { ContractInfo } from '../../lib/types/contract';
import { futuresHours, futuresKind, NIGHT_CLOSE } from './futures-hours';

export interface Session {
    /** 開盤那一天 YYYY-MM-DD（台北）。夜盤過了午夜仍是前一天 */
    day: string;
    night: boolean;
    start: number;
    end: number;
}

/** 開盤前這麼久以內的價格可能是試撮 */
const TRIAL_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
const [STOCK_OPEN, STOCK_CLOSE] = [9 * 60, 13 * 60 + 30];

type NightContract = Pick<ContractInfo, 'code' | 'security_type'> & Partial<Pick<ContractInfo, 'root' | 'category' | 'underlying_kind'>>;

/** 有夜盤的股票、ETF 期貨：上游表裡的 FUT_LATE，加上元大美債20年（RZF，日盤到 16:15）。其他國外、債券 ETF 期貨沒有夜盤 */
export const hasNight = (c: NightContract): boolean =>
    c.security_type === 'FUT' && (futuresKind(c) === 'FUT_LATE' || /^RZF/i.test(c.root || c.code));

/**
 * 期貨、選擇權有沒有夜盤：標的是股票或 ETF 的期貨只有 hasNight 那幾種有，選擇權都沒有；其他當成有。
 * 櫃買、非金電等少數指數期貨其實沒有，上游的表沒有列，這裡也分不出來
 */
export const tradesAtNight = (c: NightContract): boolean =>
    (c.security_type === 'FUT' || c.security_type === 'OPT') && (c.underlying_kind !== 'S' || hasNight(c));

/** ms 那一天（台北）開始的時段，早的在前；週末沒有。最後交易日到 13:30、沒有夜盤 */
function sessionsOn(c: ContractInfo, ms: number): Session[] {
    const p = taipeiParts(ms);
    if (p.dow % 6 === 0) return [];
    const at = (minute: number) => taipeiInstant(p.y, p.mo, p.d, 0, minute);
    const day = new Date(Date.UTC(p.y, p.mo - 1, p.d)).toISOString().slice(0, 10);
    if (c.security_type !== 'FUT') return [{ day, night: false, start: at(STOCK_OPEN), end: at(STOCK_CLOSE) }];
    const { dayOpen, dayClose, nightOpen } = futuresHours(c);
    const last = lastDayTo1330(c) === day;
    const own: Session = { day, night: false, start: at(dayOpen), end: at(last ? STOCK_CLOSE : dayClose) };
    return last || !hasNight(c) ? [own] : [own, { day, night: true, start: at(nightOpen), end: at(24 * 60 + NIGHT_CLOSE) }];
}

/** at 當時或之前最近開始的時段（可能已經收盤） */
export function lastSession(c: ContractInfo, at: number): Session {
    for (let ms = at; ; ms -= DAY_MS) {
        const found = sessionsOn(c, ms).filter(s => s.start <= at).at(-1);
        if (found) return found;
    }
}

/** at 之後最近一次開盤 */
export function nextStart(c: ContractInfo, at: number): number {
    for (let ms = at; ; ms += DAY_MS) {
        const found = sessionsOn(c, ms).find(s => s.start > at);
        if (found) return found.start;
    }
}

/** 那一天的日盤；週末 null */
export const daySession = (c: ContractInfo, at: number): Session | null => sessionsOn(c, at)[0] ?? null;

export const inSession = (c: ContractInfo, now: number): boolean => now < lastSession(c, now).end;

/** 現在是這個商品的夜盤 */
export function inNight(c: ContractInfo, now: number): boolean {
    const s = lastSession(c, now);
    return s.night && now < s.end;
}

/** 開盤前半小時內 */
export const beforeOpen = (c: ContractInfo, at: number): boolean => lastSession(c, at + TRIAL_MS).start > at;

/** 前一個平日 YYYY-MM-DD */
export function previousWeekday(day: string): string {
    let ms = Date.parse(day) - DAY_MS;
    while (new Date(ms).getUTCDay() % 6 === 0) ms -= DAY_MS;
    return new Date(ms).toISOString().slice(0, 10);
}
