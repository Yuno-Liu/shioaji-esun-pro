// src/cond/core/time.ts — fork：台北時間與股票時段（純函式）。
//
// 不直接匯入 lib/conditional/session：它連到讀寫 localStorage 的數字格式設定。
// 規則與上游相同，time-ticks.test.ts 逐點對照兩邊結果。交易所假日不在這裡判斷（以「今天有真實成交」判斷）。

const TPE_OFFSET_MS = 8 * 3600_000;
export const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3600_000;

export const STOCK_OPEN = 9 * 60;
export const STOCK_AUCTION = 13 * 60 + 25;
export const STOCK_CLOSE = 13 * 60 + 30;
/** 暫緩收盤最晚約 13:33 成交；這段期間仍接收收盤成交，但不再送單 */
export const STOCK_GRACE = 13 * 60 + 35;
/** 整股委託最晚到這時已全部失效（盤後定價交易結束） */
export const ORDERS_OVER = 14 * 60 + 30;

const pad = (n: number) => String(n).padStart(2, '0');

/** 台北日期 'YYYY-MM-DD' */
export function taipeiDate(ms: number): string {
    const t = new Date(ms + TPE_OFFSET_MS);
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** 台北當天已過的分鐘數 */
export function minuteOfDay(ms: number): number {
    const t = new Date(ms + TPE_OFFSET_MS);
    return t.getUTCHours() * 60 + t.getUTCMinutes();
}

export function isWeekday(ms: number): boolean {
    const dow = new Date(ms + TPE_OFFSET_MS).getUTCDay();
    return dow !== 0 && dow !== 6;
}

/** 台北某日 00:00 起第 minute 分鐘 */
export function instantOf(date: string, minute: number): number {
    const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, mo - 1, d) - TPE_OFFSET_MS + minute * MINUTE_MS;
}

export function isRealDate(date: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && taipeiDate(instantOf(date, 0)) === date;
}

/** 'HH:mm' → 分鐘；不合法為 null */
export function parseHhmm(time: string): number | null {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function hhmm(ms: number): string {
    const m = minuteOfDay(ms);
    return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** 這一刻所屬交易日的 13:30；收盤後與週末為下一個平日 */
export function stockDayEnd(ms: number): number {
    if (isWeekday(ms) && minuteOfDay(ms) < STOCK_CLOSE) return instantOf(taipeiDate(ms), STOCK_CLOSE);
    return nextStockClose(ms);
}

/** 下一個平日（不含今天）的 13:30 */
export function nextStockClose(ms: number): number {
    let t = instantOf(taipeiDate(ms), STOCK_CLOSE) + DAY_MS;
    while (!isWeekday(t)) t += DAY_MS;
    return t;
}

/** 平日 09:00–13:30：可以送單的時間 */
export function inStockSession(ms: number): boolean {
    const m = minuteOfDay(ms);
    return isWeekday(ms) && m >= STOCK_OPEN && m < STOCK_CLOSE;
}

/** from 到 to 之間屬於交易時段（平日 09:00–13:35）的毫秒數；假日沒有行事曆，當成交易日 */
export function watchMs(from: number, to: number): number {
    let total = 0;
    for (let day = instantOf(taipeiDate(from), 0); day < to; day += DAY_MS) {
        if (!isWeekday(day)) continue;
        total += Math.max(0, Math.min(to, day + STOCK_GRACE * MINUTE_MS) - Math.max(from, day + STOCK_OPEN * MINUTE_MS));
    }
    return total;
}

/** 平日 09:00–13:35：可以判斷條件的時間（含收盤成交） */
export function inWatchHours(ms: number): boolean {
    const m = minuteOfDay(ms);
    return isWeekday(ms) && m >= STOCK_OPEN && m < STOCK_GRACE;
}
