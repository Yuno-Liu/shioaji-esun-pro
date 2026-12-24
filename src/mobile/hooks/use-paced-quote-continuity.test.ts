// 五檔訂閱中斷過：真的 stream、quote-ownership、use-paced-quote 一起跑，只替換網路。
// 退訂、斷線、伺服器維護之後，手上那份五檔不能再當現在的買賣價，不論成交比它新或舊；收到新的才恢復。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ subscribe: vi.fn(), unsubscribe: vi.fn(), maintenance: 'a' }));
vi.mock('../../lib/shared-stream', () => ({
    createSharedStream: (o: { onOwn: () => void }) => { queueMicrotask(o.onOwn); return { isOwner: () => true, publish: () => undefined }; },
}));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => 'http://fixture.invalid', getStreamBase: () => 'http://fixture.invalid' }));
vi.mock('../../lib/api', () => ({ apiPost: vi.fn(async () => ({ success: true })) }));
vi.mock('../../lib/server-info-store', () => ({ forgetServerInfo: () => undefined, knownServerInfo: () => ({ simulation: true }), subscribeServerInfo: () => () => undefined }));
vi.mock('../../lib/shioaji', () => ({ subscribeQuote: m.subscribe, unsubscribeQuote: m.unsubscribe }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: vi.fn() }));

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
const book = (time: string, bid: string, extra: object = {}) =>
    send('bidask_stk', { code: '2330', date: '2026/12/24', time, bid_price: [bid], bid_volume: [1], ask_price: ['101'], ask_volume: [1], ...extra });
const tick = (time: string, extra: object = {}) => send('tick_stk', { code: '2330', date: '2026/12/24', time, close: '100', volume: 1, total_volume: 1, ...extra });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const STOCK = { code: '2330', security_type: 'STK', exchange: 'TSE', target_code: null } as const;

let paced: typeof import('./use-paced-quote');
let own: typeof import('../../lib/quote-ownership');
let stream: typeof import('../../lib/stream');
const offs: (() => void)[] = [];
/** 打開看這檔的畫面 */
function view(code = '2330', oddLot = false) {
    const feed = paced.pacedFeed(code, oddLot);
    offs.push(feed.subscribe(() => undefined));
    return { bid: () => feed.get()?.bidask?.bid_price[0], old: () => feed.get()?.oldBook?.bid_price[0] };
}

beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('BroadcastChannel', undefined);
    m.maintenance = 'a';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ last_maintenance: m.maintenance }) })));
    m.subscribe.mockReset().mockResolvedValue({ success: true });
    m.unsubscribe.mockReset().mockResolvedValue({ success: true });
    stream = await import('../../lib/stream');
    own = await import('../../lib/quote-ownership');
    paced = await import('./use-paced-quote');
    stream.ensureStream();
    await wait(0);
    FakeEventSource.last.onopen!();
});
afterEach(() => {
    offs.splice(0).forEach(off => off());
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('離開交易頁後只剩成交：19 分鐘後回來，成交比五檔還舊，舊五檔照樣不給；收到新的才給', async () => {
    const row = own.retainQuote(STOCK, 'Tick');
    const page = own.retainContractQuotes(STOCK);
    await wait(0);
    tick('09:58:00.000000');
    book('10:01:00.000000', '99');
    await wait(200);
    expect(view().bid()).toBe('99'); // 一直訂閱著：不管多久沒成交都是現在的
    page();
    await wait(own.RELEASE_GRACE_MS);
    expect(m.unsubscribe).toHaveBeenCalledExactlyOnceWith(STOCK, 'BidAsk');
    for (let i = 0; i < 19 * 4; i++) { send('heartbeat', {}); await wait(15_000); }
    expect([stream.getStreamStatus(), stream.streamConnectionEpoch()]).toEqual(['live', 1]); // 連線沒斷，只有五檔退訂
    const again = view();
    expect([again.bid(), again.old()]).toEqual([undefined, '99']); // 重新訂閱之前就不給
    own.retainContractQuotes(STOCK);
    await wait(paced.BOOK_WAIT_MAX_MS);
    expect([again.bid(), again.old()]).toEqual([undefined, '99']); // 等再久也不會變成現在的
    // 之後才打開的面板（五檔已經在訂閱中，但還沒有新的）也一樣
    expect(view().bid()).toBeUndefined();
    book('10:20:00.000000', '95');
    await wait(200);
    expect([again.bid(), again.old()]).toEqual(['95', undefined]);
    row();
});

it('寬限期內回來：訂閱沒有中斷，五檔照用', async () => {
    const page = own.retainContractQuotes(STOCK);
    await wait(0);
    book('10:01:00.000000', '99');
    page();
    await wait(own.RELEASE_GRACE_MS / 2);
    own.retainContractQuotes(STOCK);
    await wait(own.RELEASE_GRACE_MS * 2);
    expect(m.unsubscribe).not.toHaveBeenCalled();
    expect(view().bid()).toBe('99');
});

it('退訂後才晚到的五檔也是舊的；退訂失敗（還在訂閱）之後收到的是現在的', async () => {
    const page = own.retainContractQuotes(STOCK);
    await wait(0);
    page();
    await wait(own.RELEASE_GRACE_MS);
    book('10:01:00.000000', '99');
    await wait(200);
    expect(view().bid()).toBeUndefined();
    const again = own.retainContractQuotes(STOCK);
    await wait(0);
    m.unsubscribe.mockRejectedValue(new Error('429'));
    again();
    await wait(own.RELEASE_GRACE_MS);
    own.retainContractQuotes(STOCK);
    book('10:02:00.000000', '98');
    await wait(200);
    expect(view().bid()).toBe('98');
});

it('斷線：畫面開著也立刻不給；連上後收到新的才恢復', async () => {
    own.retainContractQuotes(STOCK);
    await wait(0);
    book('10:01:00.000000', '99');
    await wait(200);
    const page = view();
    expect(page.bid()).toBe('99');
    FakeEventSource.last.onerror!();
    await wait(200);
    expect([page.bid(), page.old()]).toEqual([undefined, '99']);
    await wait(5_000);
    FakeEventSource.last.onopen!();
    await wait(paced.BOOK_WAIT_MAX_MS);
    expect(page.bid()).toBeUndefined();
    book('10:03:00.000000', '97');
    await wait(200);
    expect(page.bid()).toBe('97');
});

it('伺服器每日維護（連線沒斷、訂閱被清掉）：手上的也算舊的', async () => {
    own.retainContractQuotes(STOCK);
    await wait(60_000); // 第一次健康檢查記下維護時間
    book('08:20:00.000000', '99');
    await wait(200);
    const page = view();
    expect(page.bid()).toBe('99');
    m.maintenance = 'b';
    await wait(60_000);
    expect(page.bid()).toBeUndefined();
});

it('連續月份：以近月代碼看的畫面，實際月份的五檔中斷時一樣不給', async () => {
    const TXF = { code: 'TXFR1', target_code: 'TXFL6', security_type: 'FUT', exchange: 'TAIFEX' } as const;
    stream.registerCodeAlias('TXFL6', 'TXFR1');
    const page = own.retainContractQuotes(TXF);
    await wait(0);
    book('10:01:00.000000', '99', { code: 'TXFL6' });
    await wait(200);
    expect(view('TXFR1').bid()).toBe('99');
    page();
    await wait(own.RELEASE_GRACE_MS);
    expect([view('TXFR1').bid(), view('TXFL6').bid()]).toEqual([undefined, undefined]);
    book('10:01:01.000000', '98', { code: 'TXFL6' }); // 晚到的
    await wait(200);
    expect([view('TXFR1').bid(), view('TXFL6').bid()]).toEqual([undefined, undefined]);
    own.retainContractQuotes({ ...TXF, code: 'TXFL6', target_code: null });
    await wait(0);
    book('10:05:00.000000', '97', { code: 'TXFL6' });
    await wait(200);
    expect([view('TXFR1').bid(), view('TXFL6').bid()]).toEqual(['97', '97']);
});

it('盤中零股與整股分開算', async () => {
    own.retainContractQuotes(STOCK);
    const odd = own.retainContractQuotes(STOCK, { oddLot: true });
    await wait(0);
    book('10:01:00.000000', '99');
    book('10:01:00.000000', '98.5', { intraday_odd: true });
    odd();
    await wait(own.RELEASE_GRACE_MS);
    expect([view().bid(), view('2330', true).bid()]).toEqual(['99', undefined]);
});
