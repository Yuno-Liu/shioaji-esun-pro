// src/cond/server/clock.ts — fork：時間與計時器的注入點，測試用假時鐘。

export interface Clock {
    /** epoch 毫秒 */
    now(): number;
    /** 單調時鐘（毫秒），不受校時影響 */
    mono(): number;
    after(ms: number, fn: () => void): () => void;
    every(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
    now: () => Date.now(),
    mono: () => performance.now(),
    after(ms, fn) {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
    },
    every(ms, fn) {
        const timer = setInterval(fn, ms);
        return () => clearInterval(timer);
    },
};

export const sleep = (clock: Clock, ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise(resolve => { clock.after(ms, resolve); });

const TPE_OFFSET_MS = 8 * 3600_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** 台北牆鐘；與機器時區無關 */
export function taipei(ms: number): { date: string; minutes: number; dow: number } {
    const d = new Date(ms + TPE_OFFSET_MS);
    return {
        date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
        minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
        dow: d.getUTCDay(),
    };
}

/** 股票的交易日：平日為當天，週末取前一個星期五（那是目前參考價所屬的日期） */
export function stockTradingDay(ms: number): string {
    const { dow } = taipei(ms);
    const back = dow === 6 ? 1 : dow === 0 ? 2 : 0;
    return taipei(ms - back * 86_400_000).date;
}

/** 行情自帶的台北日期與時間 → epoch 毫秒；格式不符回 null */
export function taipeiTimestamp(date: string | undefined, time: string | undefined): number | null {
    const d = /^(\d{4})[-/](\d{2})[-/](\d{2})/.exec(date ?? '');
    const t = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(time ?? '');
    if (!d || !t) return null;
    const ms = Number((t[4] ?? '').padEnd(3, '0').slice(0, 3));
    return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]), Number(t[3]), ms) - TPE_OFFSET_MS;
}
