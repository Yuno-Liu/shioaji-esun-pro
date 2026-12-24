// 五檔太久沒動靜時再送一次訂閱：真的 stream 與 quote-ownership 一起跑，只替換網路
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ subscribe: vi.fn(), unsubscribe: vi.fn(), contract: undefined as unknown }));
vi.mock('../../lib/shared-stream', () => ({
    createSharedStream: (o: { onOwn: () => void }) => { queueMicrotask(o.onOwn); return { isOwner: () => true, publish: () => undefined }; },
}));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => 'http://fixture.invalid', getStreamBase: () => 'http://fixture.invalid' }));
vi.mock('../../lib/api', () => ({ apiPost: vi.fn(async () => ({ success: true })) }));
vi.mock('../../lib/server-info-store', () => ({ forgetServerInfo: () => undefined, knownServerInfo: () => ({ simulation: true }), subscribeServerInfo: () => () => undefined }));
vi.mock('../../lib/shioaji', () => ({ subscribeQuote: m.subscribe, unsubscribeQuote: m.unsubscribe }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async () => m.contract }));

class FakeEventSource {
    static last: FakeEventSource;
    on = new Map<string, (e: { data: string }) => void>();
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { FakeEventSource.last = this; }
    addEventListener(name: string, l: (e: { data: string }) => void) { this.on.set(name, l); }
    close() { /* 不需要 */ }
}
const send = (name: string, data: object) => FakeEventSource.last.on.get(name)!({ data: JSON.stringify(data) });
const book = (code = '2330') => send('bidask_stk', { code, date: '2026/12/24', time: '10:00:00.000000', bid_price: ['99'], bid_volume: [1], ask_price: ['101'], ask_volume: [1] });
const tick = () => send('tick_stk', { code: '2330', date: '2026/12/24', time: '10:00:00.000000', close: '100', volume: 1, total_volume: 1 });
/** 時間過去，心跳照常 */
const pass = async (sec: number) => { for (let i = 0; i < sec; i += 5) { send('heartbeat', {}); await vi.advanceTimersByTimeAsync(5_000); } };
/** 台北 2026-12-24（四）的時刻 */
const at = (h: number, mi = 0) => vi.setSystemTime(Date.UTC(2026, 11, 24, h - 8, mi));
const STOCK = { code: '2330', security_type: 'STK', exchange: 'TSE', target_code: null } as unknown as ContractBase;
const again = () => m.subscribe.mock.calls.slice(2).map(c => c[1]);

let own: typeof import('../../lib/quote-ownership');
let quiet: typeof import('./quiet-book');
const offs: (() => void)[] = [];
/** 打開看五檔的畫面，等訂閱送完 */
async function look(contract = STOCK, options?: { oddLot?: boolean }) {
    const drop = own.retainContractQuotes(contract, options);
    const unwatch = quiet.watchQuietBook(contract, options?.oddLot === true);
    const leave = () => { unwatch(); drop(); };
    offs.push(leave);
    await vi.advanceTimersByTimeAsync(0);
    return leave;
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    at(10);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ last_maintenance: 'a' }) })));
    m.subscribe.mockReset().mockResolvedValue({ success: true });
    m.unsubscribe.mockReset().mockResolvedValue({ success: true });
    const stream = await import('../../lib/stream');
    own = await import('../../lib/quote-ownership');
    quiet = await import('./quiet-book');
    stream.ensureStream();
    await vi.advanceTimersByTimeAsync(0);
    FakeEventSource.last.onopen!();
});
afterEach(() => {
    offs.splice(0).forEach(off => off());
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('30 秒沒有五檔：再送一次成交與五檔的訂閱，之後每 30 秒最多一次；手上的五檔照用', async () => {
    const paced = await import('../hooks/use-paced-quote');
    const feed = paced.pacedFeed('2330');
    offs.push(feed.subscribe(() => undefined));
    await look();
    await look(); // 交易頁上面再開下單面板：只算一份
    book();
    await vi.advanceTimersByTimeAsync(50); // 行情每 50 ms 通知一次
    await pass(25);
    tick(); // 只有成交不算
    expect(again()).toEqual([]);
    await pass(5);
    expect(again()).toEqual(['Tick', 'BidAsk']);
    await pass(25);
    expect(again()).toHaveLength(2);
    await pass(5);
    expect(again()).toHaveLength(4);
    expect(feed.get()).toMatchObject({ bidask: { bid_price: ['99'] } });
    expect(m.unsubscribe).not.toHaveBeenCalled();
});

it('五檔照常更新：不送', async () => {
    await look();
    for (let i = 0; i < 6; i++) { book(); await pass(20); }
    expect(again()).toEqual([]);
});

it('在背景、斷線、收盤後都不送；回到前景後才送', async () => {
    await look();
    (document as { visibilityState: string }).visibilityState = 'hidden';
    await pass(60);
    expect(again()).toEqual([]);
    (document as { visibilityState: string }).visibilityState = 'visible';
    await pass(5);
    expect(again()).toEqual(['Tick', 'BidAsk']);
    FakeEventSource.last.onerror!();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(again()).toHaveLength(2);
    FakeEventSource.last.onopen!();
    at(13, 30);
    await pass(60);
    expect(again()).toHaveLength(2);
});

it('期貨夜盤是它的交易時段，股票不是；指數與美股不處理', async () => {
    at(20);
    await look();
    await look({ ...STOCK, code: 'IX0001', security_type: 'IND' } as ContractBase);
    await look({ ...STOCK, code: 'US:AAPL', region: 'US' } as ContractBase);
    await look({ ...STOCK, code: 'TXFL6', security_type: 'FUT' } as ContractBase);
    m.subscribe.mockClear();
    await pass(30);
    expect(m.subscribe.mock.calls.map(c => [(c[0] as ContractBase).code, c[1]])).toEqual([['TXFL6', 'Tick'], ['TXFL6', 'BidAsk']]);
});

it('盤中零股：送的是零股訂閱', async () => {
    await look(STOCK, { oddLot: true });
    m.subscribe.mockClear();
    await pass(30);
    expect(m.subscribe.mock.calls).toEqual([[STOCK, 'Tick', { oddLot: true }], [STOCK, 'BidAsk', { oddLot: true }]]);
});

it('重送一直沒有回應：10 秒後放手，不擋住別的商品的訂閱', async () => {
    await look();
    m.subscribe.mockImplementation((c: ContractBase) => (c.code === '2330' ? new Promise(() => undefined) : Promise.resolve({ success: true })));
    await pass(30);
    const other = { ...STOCK, code: '2317' } as ContractBase;
    offs.push(own.retainQuote(other, 'Tick'));
    await pass(15);
    expect(m.subscribe).not.toHaveBeenCalledWith(other, 'Tick'); // 成交、五檔各等 10 秒
    await pass(5);
    expect(m.subscribe).toHaveBeenCalledWith(other, 'Tick');
});

it('離開後不再送；前一次還沒結束也不再送', async () => {
    const leave = await look();
    let done!: () => void;
    m.subscribe.mockImplementation(() => new Promise<void>(resolve => { done = resolve; }));
    await pass(35);
    expect(again()).toEqual(['Tick']);
    leave();
    done();
    await pass(60);
    expect(again()).toEqual(['Tick']); // 排隊中的五檔已經沒人看，也不送
    expect(m.unsubscribe.mock.calls.map(c => c[1])).toEqual(['Tick', 'BidAsk']);
});

/** 第 30 秒重送的成交訂閱逾時；回傳讓它晚到成功 */
async function timedOut() {
    let done!: () => void;
    m.subscribe.mockReset().mockResolvedValue({ success: true }).mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
    await pass(45);
    return async () => { done(); await vi.advanceTimersByTimeAsync(0); };
}
const dropped = () => m.unsubscribe.mock.calls.map(c => c[1]);

it('重送逾時、離開後才成功：再退訂一次；還有人看就不退訂', async () => {
    const leave = await look();
    const stay = await look();
    const arrive = await timedOut();
    leave();
    await pass(5);
    await arrive();
    expect(dropped()).toEqual([]);
    const again = await timedOut();
    stay();
    await pass(5);
    expect(dropped()).toEqual(['Tick', 'BidAsk']);
    await again();
    expect(dropped()).toEqual(['Tick', 'BidAsk', 'Tick']);
});

it('第一次失敗、重送逾時後才成功：還在看就留著，離開時退訂', async () => {
    m.subscribe.mockRejectedValue(new Error('429'));
    const leave = await look();
    const arrive = await timedOut();
    await arrive();
    expect(dropped()).toEqual([]);
    leave();
    await pass(5);
    expect(dropped().sort()).toEqual(['BidAsk', 'Tick']);
});

it('第一次失敗、重送逾時，離開後才成功：馬上退訂', async () => {
    m.subscribe.mockRejectedValue(new Error('429'));
    const leave = await look();
    const late = await timedOut();
    leave();
    await pass(5);
    expect(dropped()).toEqual(['BidAsk']);
    await late();
    expect(dropped()).toEqual(['BidAsk', 'Tick']);
});

it('第一次訂閱失敗的：30 秒後重新訂閱', async () => {
    m.subscribe.mockRejectedValue(new Error('429'));
    await look();
    m.subscribe.mockReset().mockResolvedValue({ success: true });
    await pass(30);
    expect(m.subscribe.mock.calls.map(c => c[1])).toEqual(['Tick', 'BidAsk']);
});

it('手機畫面：看五檔的 usePacedQuote 會監看，只看成交的自選列不會', async () => {
    const { createElement } = await import('react');
    const { act, create } = await import('react-test-renderer');
    const { usePacedQuote, useTickQuote } = await import('../hooks/use-paced-quote');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.contract = STOCK;
    const show = async (hook: () => unknown) => {
        let root!: import('react-test-renderer').ReactTestRenderer;
        await act(async () => { root = create(createElement(() => { hook(); return null; })); });
        m.subscribe.mockClear();
        await act(async () => { await pass(30); });
        const calls = m.subscribe.mock.calls.map(c => c[1]);
        await act(async () => { root.unmount(); });
        await act(async () => { await pass(30); });
        return calls;
    };
    expect(await show(() => useTickQuote('2330'))).toEqual([]);
    expect(await show(() => usePacedQuote('2330'))).toEqual(['Tick', 'BidAsk']);
});
