// 畫面錯誤的本機紀錄：遮掉個資、只留最近幾筆、儲存不可用時不丟出
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ERROR_RECORD_KEY, errorSummary, MAX_RECORDS, recordUiError, type UiErrorRecord } from './error-record';

let store: Map<string, string>;
beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('遮掉姓名、帳號、身分證字號、金額與主機名稱，保留錯誤本身', () => {
    expect(errorSummary(new SyntaxError('Unexpected token \'x\', "x{"name":"王小明","id":"A123456789"}" is not valid JSON')))
        .toBe('SyntaxError: Unexpected token \'x\', "…" is not valid JSON');
    expect(errorSummary(new Error('帳戶 9A95-0123456 餘額 1,234,567.5 不正確'))).toBe('Error: 帳戶 *** 餘額 *** 不正確');
    expect(errorSummary(new TypeError('Failed to fetch dynamically imported module: https://my-pc.example.ts.net/orders-page-Dkq_LmNo.js?t=1')))
        .toBe('TypeError: Failed to fetch dynamically imported module: orders-page-Dkq_LmNo.js');
    expect(errorSummary(new TypeError("Cannot read properties of undefined (reading 'price')"))).toContain("(reading 'price')");
    expect(errorSummary(undefined)).toBe('沒有錯誤說明');
});

it('同一個錯誤重複發生只佔一筆（更新時間與次數），不擠掉其他錯誤', () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24) });
    recordUiError('render', new Error('a'));
    for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(1_000);
        recordUiError('load', new TypeError('spark'));
        recordUiError('load', new TypeError('logo'));
    }
    vi.useRealTimers();
    expect(JSON.parse(store.get(ERROR_RECORD_KEY)!)).toEqual([
        { at: '2026-12-24T00:00:00.000Z', where: 'render', text: 'Error: a' },
        { at: '2026-12-24T00:00:10.000Z', where: 'load', text: 'TypeError: spark', count: 10 },
        { at: '2026-12-24T00:00:10.000Z', where: 'load', text: 'TypeError: logo', count: 10 },
    ]);
});

it('只留最近幾筆；儲存內容損壞或不可用時不丟出', () => {
    for (const c of 'abcdefg') recordUiError('root', new Error(c));
    const saved = JSON.parse(store.get(ERROR_RECORD_KEY)!) as UiErrorRecord[];
    expect(saved).toHaveLength(MAX_RECORDS);
    expect(saved.at(-1)).toMatchObject({ where: 'root', text: 'Error: g' });
    store.set(ERROR_RECORD_KEY, '{壞掉');
    expect(() => recordUiError('root', new Error('x'))).not.toThrow();
    vi.stubGlobal('localStorage', undefined);
    expect(() => recordUiError('root', new Error('x'))).not.toThrow();
});
