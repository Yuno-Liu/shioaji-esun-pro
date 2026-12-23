// src/cond/server/logger.ts — fork：容器日誌。
//
// 只收固定的事件名稱與少數安全欄位（plan id、狀態、代碼、數字）。不接受任意物件或錯誤訊息，
// 因此帳號、姓名、token 與券商原始回應不會經由日誌外流（docs/fork/conditional-orders.md §8.1）。

export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, LogValue>;
export interface Logger {
    info(event: string, fields?: LogFields): void;
    warn(event: string, fields?: LogFields): void;
}

/** 代碼與識別碼的字元；含空白、中文或標點的內容一律視為原始文字，不寫出 */
const SAFE = /^[\w.:#|/-]{0,80}$/;
/** 8 碼以上的連續數字可能是帳號 */
const LONG_DIGITS = /\d{8,}/;

export function safeValue(value: LogValue): LogValue {
    if (typeof value !== 'string') return value;
    return SAFE.test(value) && !LONG_DIGITS.test(value) ? value : '[redacted]';
}

export function createLogger(write: (line: string) => void, now: () => number = Date.now): Logger {
    const emit = (level: string, event: string, fields: LogFields = {}) => {
        const out: Record<string, LogValue> = { at: new Date(now()).toISOString(), level, event };
        for (const [key, value] of Object.entries(fields)) if (value !== undefined) out[key] = safeValue(value);
        write(JSON.stringify(out));
    };
    return { info: (e, f) => emit('info', e, f), warn: (e, f) => emit('warn', e, f) };
}

export const consoleLogger = (): Logger => createLogger(line => { process.stdout.write(`${line}\n`); });
export const silentLogger: Logger = { info: () => undefined, warn: () => undefined };
