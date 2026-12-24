// 手機的節流行情 hook：每秒最多重繪約 10 次、只在用得到的欄位改變時重繪；自選列只訂成交；舊五檔不當成現在的
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QuoteState } from '../../lib/stream';

const m = vi.hoisted(() => ({
    quotes: new Map<string, unknown>(),
    listeners: new Map<string, Set<() => void>>(),
    retained: [] as string[],
    contract: { code: '2330', security_type: 'STK' } as Record<string, unknown>,
}));
vi.mock('../../lib/stream', () => ({
    ensureStream: () => undefined,
    getQuote: (code: string, odd = false) => m.quotes.get(`${code}${odd ? ':odd' : ''}`),
    subscribeQuoteStore: (code: string, l: () => void, odd = false) => {
        const key = `${code}${odd ? ':odd' : ''}`;
        const set = m.listeners.get(key) ?? new Set();
        m.listeners.set(key, set.add(l));
        return () => { set.delete(l); };
    },
}));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async () => m.contract }));
vi.mock('../../lib/quote-ownership', () => {
    const hold = (what: string) => { m.retained.push(what); return () => { m.retained.splice(m.retained.indexOf(what), 1); }; };
    return { retainQuote: (_c: unknown, type: string) => hold(type), retainContractQuotes: (_c: unknown, o?: { oddLot?: boolean }) => hold(o?.oddLot ? 'all:odd' : 'all') };
});

import { BOOK_WAIT_MS, sameBest, sameTrade, usePacedQuote, useTickQuote, type SameQuote } from './use-paced-quote';

const tick = (close: string, time = '10:00:00.000000', simtrade = false) => ({ code: '2330', date: '2026/12/24', time, close, simtrade });
const book = (bid: string, volume = 1, time = '10:00:00.000000') => ({ code: '2330', date: '2026/12/24', time, bid_price: [bid], bid_volume: [volume], ask_price: ['101'], ask_volume: [1], simtrade: false });
function push(next: object, code = '2330') {
    m.quotes.set(code, { ...(m.quotes.get(code) as object), ...next });
    m.listeners.get(code)?.forEach(l => l());
}

let root: ReactTestRenderer | undefined;
let seen: (QuoteState | undefined)[] = [];
const last = () => seen.at(-1);
async function mount(hook: () => unknown) {
    seen = [];
    function Probe() { seen.push(hook() as QuoteState | undefined); return null; }
    await act(async () => { root = create(createElement(Probe)); });
}
const paced = (options?: { oddLot?: boolean; same?: SameQuote }) => mount(() => usePacedQuote('2330', options));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    m.quotes.clear();
    m.listeners.clear();
    m.retained.length = 0;
    m.contract = { code: '2330', security_type: 'STK' };
});
afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = undefined;
    vi.useRealTimers();
});

it('每 50 ms 一筆行情：一秒最多重繪約 10 次，停下後顯示最後一筆', async () => {
    m.quotes.set('2330', { tick: tick('100'), bidask: book('99') });
    await paced();
    const before = seen.length;
    for (let i = 1; i <= 20; i++) {
        await act(async () => { push({ tick: tick(String(100 + i)) }); });
        await wait(50);
    }
    expect(seen.length - before).toBeLessThanOrEqual(11);
    expect(seen.length - before).toBeGreaterThanOrEqual(9);
    await wait(100);
    expect(last()?.tick?.close).toBe('120');
});

it('閒置後的第一筆立即顯示，不等 100 ms', async () => {
    m.quotes.set('2330', { tick: tick('100') });
    await paced();
    await wait(1_000);
    await act(async () => { push({ tick: tick('101') }); });
    expect(last()?.tick?.close).toBe('101');
});

it('進入試撮前最後一筆真實成交還沒顯示：先顯示它，再顯示試撮', async () => {
    m.quotes.set('2330', { tick: tick('100') });
    await paced();
    await act(async () => { push({ tick: tick('101') }); });
    await act(async () => { push({ tick: tick('102') }); }); // 等節流中
    await act(async () => { push({ tick: tick('90', '13:25:00.000000', true) }); });
    await wait(100);
    expect(seen.map(q => q?.tick?.close).slice(-2)).toEqual(['102', '90']);
});

it('sameTrade：只有五檔改變不重繪', async () => {
    m.quotes.set('2330', { tick: tick('100'), bidask: book('99') });
    await paced({ same: sameTrade });
    const before = seen.length;
    await act(async () => { push({ bidask: book('98') }); });
    await wait(200);
    expect(seen.length).toBe(before);
    await act(async () => { push({ tick: tick('100') }); }); // 同價但量變了：標頭要更新
    expect(seen.length).toBe(before + 1);
});

it('sameBest：成交價與買賣一不變就不重繪；任一改變、進入試撮、換分鐘才重繪', async () => {
    m.quotes.set('2330', { tick: tick('100'), bidask: book('99') });
    await paced({ same: sameBest });
    const redraws = async (next: object) => {
        const before = seen.length;
        await act(async () => { push(next); });
        await wait(200);
        return seen.length - before;
    };
    expect(await redraws({ tick: tick('100', '10:00:01.000000'), bidask: book('99', 500) })).toBe(0);
    expect(await redraws({ bidask: book('98') })).toBe(1);
    expect(last()?.bidask?.bid_price[0]).toBe('98');
    expect(await redraws({ tick: tick('100.5') })).toBe(1);
    expect(await redraws({ tick: tick('100.5', '10:00:02.000000', true) })).toBe(1);
    expect(await redraws({ tick: tick('100.5', '10:01:00.000000', true) })).toBe(1);
});

it('進頁時的五檔是上次留下的（成交比它新）：先不給；新的到了就用新的', async () => {
    m.quotes.set('2330', { tick: tick('105', '10:10:00.000000'), bidask: book('99') });
    await paced();
    expect(last()?.tick?.close).toBe('105');
    expect(last()?.bidask).toBeUndefined();
    await wait(200);
    await act(async () => { push({ tick: tick('106', '10:10:01.000000') }); });
    expect(last()?.bidask).toBeUndefined();
    await wait(200);
    await act(async () => { push({ bidask: book('104', 1, '10:10:02.000000') }); });
    expect(last()?.bidask?.bid_price[0]).toBe('104');
});

it('收盤後沒有新的五檔：等 BOOK_WAIT_MS 後照舊顯示手上這份', async () => {
    m.quotes.set('2330', { tick: tick('105', '14:30:00.000000'), bidask: book('99', 1, '13:30:00.000000') });
    await paced();
    expect(last()?.bidask).toBeUndefined();
    await wait(BOOK_WAIT_MS);
    expect(last()?.bidask?.bid_price[0]).toBe('99');
});

it('五檔和成交同時的：進頁就顯示', async () => {
    m.quotes.set('2330', { tick: tick('100', '10:00:01.000000'), bidask: book('99') });
    await paced();
    expect(last()?.bidask?.bid_price[0]).toBe('99');
});

it('訂閱：usePacedQuote 訂成交與五檔（零股分開），卸載即釋放', async () => {
    await paced();
    expect(m.retained).toEqual(['all']);
    await act(async () => { root!.unmount(); });
    expect(m.retained).toEqual([]);
    await paced({ oddLot: true });
    expect(m.retained).toEqual(['all:odd']);
});

it('自選列 useTickQuote：只訂成交；指數與美股照原本的訂法；五檔改變不重繪', async () => {
    m.quotes.set('2330', { tick: tick('100'), bidask: book('99') });
    await mount(() => useTickQuote('2330'));
    expect(m.retained).toEqual(['Tick']);
    const before = seen.length;
    await act(async () => { push({ bidask: book('98') }); });
    expect(seen.length).toBe(before);
    await act(async () => { push({ tick: tick('101') }); });
    expect(last()?.tick?.close).toBe('101');
    for (const contract of [{ code: 'IX0001', security_type: 'IND' }, { code: 'AAPL', security_type: 'STK', region: 'US' }]) {
        await act(async () => { root!.unmount(); });
        m.contract = contract;
        await mount(() => useTickQuote(contract.code));
        expect(m.retained).toEqual(['all']);
    }
});
