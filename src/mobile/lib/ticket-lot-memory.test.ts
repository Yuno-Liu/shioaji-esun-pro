// 記住每檔上次用整股還是零股：只存本機、有上限，只用在沒有指定內容的開啟
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TicketRequest } from './mobile-store';
import { LOT_MEMORY_KEY, LOT_MEMORY_MAX, opensInOddLot, rememberTicketLot } from './ticket-lot-memory';

const store = new Map<string, string>();
beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

const stk = (code = '2330') => ({ code, security_type: 'STK' as const });
const plain: TicketRequest = { code: '2330', action: 'Buy', price: null, source: 'button', seq: 1 };

it('零股記住、整股忘掉；別檔不受影響', () => {
    expect(opensInOddLot(plain, stk())).toBe(false);
    rememberTicketLot(stk(), true);
    expect([opensInOddLot(plain, stk()), opensInOddLot({ ...plain, action: null }, stk()), opensInOddLot(plain, stk('2317'))]).toEqual([true, true, false]);
    rememberTicketLot(stk(), false);
    expect(opensInOddLot(plain, stk())).toBe(false);
});

it.each<[string, Partial<TicketRequest>]>([
    ['指定整股', { lot: 'Common' }], ['指定盤後零股', { lot: 'Odd' }], ['帶信用條件', { cond: 'Cash' }], ['當沖先賣', { daytradeShort: true }],
    ['帶價格（五檔、圖表）', { price: 100 }], ['帶數量（再下一筆）', { quantity: 5 }], ['賣出', { action: 'Sell' }], ['持倉加碼', { source: 'position' }],
])('%s：不套用', (_name, over) => {
    rememberTicketLot(stk(), true);
    expect(opensInOddLot({ ...plain, ...over }, stk())).toBe(false);
});

it('最多 LOT_MEMORY_MAX 檔，擠掉最舊的', () => {
    for (let i = 0; i <= LOT_MEMORY_MAX; i++) rememberTicketLot(stk(String(1000 + i)), true);
    expect(JSON.parse(store.get(LOT_MEMORY_KEY)!)).toHaveLength(LOT_MEMORY_MAX);
    expect([opensInOddLot(plain, stk('1000')), opensInOddLot(plain, stk(String(1000 + LOT_MEMORY_MAX)))]).toEqual([false, true]);
});

it('期貨、權證不記；儲存壞掉或不能用都當作整股', () => {
    rememberTicketLot({ code: 'TXFA7', security_type: 'FUT' }, true);
    expect(store.size).toBe(0);
    store.set(LOT_MEMORY_KEY, '{bad');
    expect(opensInOddLot(plain, stk())).toBe(false);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } });
    expect(() => rememberTicketLot(stk(), true)).not.toThrow();
    expect(opensInOddLot(plain, stk())).toBe(false);
});
