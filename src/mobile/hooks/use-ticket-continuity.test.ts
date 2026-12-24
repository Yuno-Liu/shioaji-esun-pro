// 下單面板的成交價：真的 stream、quote-ownership、use-paced-quote、use-live-snapshot 一起跑，只替換網路與帳戶。
// 離開後再回來、斷線：中斷前的成交與快取的快照不能當現在的價，也不能擋住之後的補帶；一直訂閱著的照用。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';

const m = vi.hoisted(() => ({ snapshots: vi.fn() }));
vi.mock('../../lib/shared-stream', () => ({
    createSharedStream: (o: { onOwn: () => void }) => { queueMicrotask(o.onOwn); return { isOwner: () => true, publish: () => undefined }; },
}));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => 'http://fixture.invalid', getStreamBase: () => 'http://fixture.invalid' }));
vi.mock('../../lib/api', () => ({ apiPost: vi.fn(async () => ({ success: true })) }));
vi.mock('../../lib/server-info-store', () => ({ SERVER_MODE_CHANGED_MESSAGE: '', getServerModeVersion: () => 0, forgetServerInfo: () => undefined, knownServerInfo: () => ({ simulation: true }), subscribeServerInfo: () => () => undefined, useServerInfo: () => ({ simulation: true }) }));
vi.mock('../../lib/shioaji', () => ({ subscribeQuote: vi.fn(async () => ({ success: true })), unsubscribeQuote: vi.fn(async () => ({ success: true })), fetchSnapshots: m.snapshots }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async (code: string) => stock(code), useContract: (code: string | null) => (code ? stock(code) : undefined) }));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => true }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ accounts: [], selectedStock: undefined, selectedFutures: undefined, loaded: true, loadError: false }) }));
vi.mock('../../lib/trading-state', () => {
    const state = { trades: [], positions: [], queries: { positions: { updatedAt: 1 }, orders: { updatedAt: 1 } } };
    return { getTradingState: () => state, subscribeTradingState: () => () => undefined };
});
vi.mock('../../lib/order-account', () => ({ captureSelectedAccount: () => undefined }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/esun', () => ({ isEsunAccount: () => false }));
vi.mock('../../lib/order-route', () => ({ esunStockLegProblem: () => null }));
vi.mock('../../lib/risk', () => ({ checkOrderAllowed: () => null, useRiskSettings: () => ({}), dailyLossLimitReached: () => false }));
vi.mock('../../lib/conditional/exit-intent', () => ({ manualExitCheck: () => null }));
vi.mock('../../lib/trade', () => ({ notify: vi.fn(), OrderConfirmCancelled: class extends Error {} }));
vi.mock('../../lib/order-outcome', () => ({ reconcileAfterUnknownOutcome: vi.fn() }));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: vi.fn() }));
vi.mock('../components/route-badge', () => ({ useOrderRoute: () => ({ esun: false, broker: '永豐', simulation: true }) }));

import { isFeedHeld } from '../../lib/book-continuity';
import { observeMarketSnapshots } from '../../lib/market-snapshot-store';
import { subscribeQuote } from '../../lib/shioaji';
import { RELEASE_GRACE_MS, retainContractQuotes } from '../../lib/quote-ownership';
import { apiPost } from '../../lib/api';
import { ensureStream, registerSubscription, unregisterSubscription } from '../../lib/stream';
import type { TicketLot, TicketRequest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { SNAPSHOT_WAIT_MS } from './use-live-snapshot';
import { useMobileTicket, type MobileTicket } from './use-mobile-ticket';

function stock(code: string) {
    return { code, name: code, security_type: 'STK', exchange: 'TSE', target_code: null, reference: 98, limit_up: 107, limit_down: 89, day_trade: 'Yes', update_date: '2026/12/24' } as unknown as ContractInfo;
}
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
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** 時間過去，伺服器心跳照常（連線沒斷） */
const pass = async (min: number) => { for (let i = 0; i < min * 4; i++) { send('heartbeat', {}); await wait(15_000); } };
let code = '';
let serial = 1000;
const now = () => new Date(Date.now() + 8 * 3600_000).toISOString();
const tick = (close: string, extra: object = {}) => send('tick_stk', { code, date: now().slice(0, 10).replaceAll('-', '/'), time: `${now().slice(11, 19)}.000000`, close, volume: 1, total_volume: 1, ...extra });
const snap = (close: number): Snapshot => ({ code, close, datetime: `${now().slice(0, 10)} ${now().slice(11, 19)}` }) as unknown as Snapshot;

let root: ReactTestRenderer | undefined;
let t!: MobileTicket;
const offs: (() => void)[] = [];
/** 打開交易頁（整股成交與五檔）；回傳離開 */
async function page() {
    const off = retainContractQuotes(stock(code));
    offs.push(off);
    await wait(0);
    return async () => { off(); await wait(RELEASE_GRACE_MS); };
}
async function open(lot?: TicketLot) {
    const request = { seq: 1, code, action: 'Buy', openedAt: Date.now(), ...(lot ? { lot } : {}) } as unknown as TicketRequest;
    const contract = stock(code);
    function Probe() { t = useMobileTicket(request, contract); return null; }
    await act(async () => { root = create(createElement(Probe)); });
}
const shown = () => ({ last: t.quote.last, source: t.quote.lastSource, field: t.fields.priceText });

beforeAll(async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 2, 0) }); // 台北 10:00
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ last_maintenance: 'a' }) })));
    ensureStream();
    await wait(0);
    FakeEventSource.last.onopen!();
});
beforeEach(() => {
    vi.setSystemTime(Date.UTC(2026, 11, 24, 2, 0));
    code = String(++serial);
    m.snapshots.mockReset().mockImplementation(() => new Promise(() => undefined));
    setResumeGateForTest({ state: 'ready', resumeSeq: 0, staleAcknowledged: false });
});
afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = undefined;
    offs.splice(0).forEach(off => off());
    await wait(RELEASE_GRACE_MS);
});
afterAll(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** 10:01 看過 100 元後離開，19 分鐘後回來 */
async function comeBack() {
    const leave = await page();
    tick('100');
    await wait(200);
    await leave();
    await pass(19);
    await page();
}

it('離開 19 分鐘後回來：舊成交不當即時價，重讀快照後才帶入；之後不跟價', async () => {
    await comeBack();
    let answer!: (list: Snapshot[]) => void;
    m.snapshots.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await open();
    await wait(200);
    expect(m.snapshots).toHaveBeenCalledOnce();
    expect(shown()).toEqual({ last: null, source: null, field: '' }); // 不帶參考價：等快照時不能預覽
    expect(t.priceAwaiting).toBe(true);
    await act(async () => { t.stepPriceBy(1); }); // 步進也不拿參考價起算
    expect(t.fields.priceText).toBe('');
    await act(async () => { answer([snap(105)]); });
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '105' });
    expect(t.priceAwaiting).toBe(false);
    tick('106');
    await wait(200);
    expect(shown()).toEqual({ last: 106, source: 'trade', field: '105' });
});

it('快照還沒回來就有新成交：用新成交帶入', async () => {
    await comeBack();
    await open();
    tick('104');
    await wait(200);
    expect(shown()).toEqual({ last: 104, source: 'trade', field: '104' });
});

it('快照讀不到：成交停用，照樣可以自己輸入或用平盤；之後的成交不蓋掉', async () => {
    await comeBack();
    m.snapshots.mockRejectedValue(new Error('503'));
    await open();
    await wait(200);
    expect(shown()).toEqual({ last: null, source: null, field: '98' }); // 讀不到：改帶參考價並標示
    expect([t.priceSource, t.priceAwaiting, t.snapshotLoading]).toEqual(['reference', false, false]);
    await act(async () => { t.pickPrice(98); });
    expect(t.priceStale).toBe(false);
    await act(async () => { t.setPriceText('97.5'); });
    tick('104');
    await wait(200);
    expect(shown()).toEqual({ last: 104, source: 'trade', field: '97.5' });
    expect(m.snapshots).toHaveBeenCalledOnce(); // 失敗不自己重試
});

it('等快照時使用者已經輸入價格：快照到了也不蓋掉', async () => {
    await comeBack();
    let answer!: (list: Snapshot[]) => void;
    m.snapshots.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await open();
    await wait(0);
    await act(async () => { t.setPriceText('97'); });
    expect(t.priceAwaiting).toBe(false);
    await act(async () => { answer([snap(105)]); });
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '97' });
});

it('一直訂閱著、只是 19 分鐘沒有成交：照用，不讀快照', async () => {
    await page();
    tick('100');
    await pass(19);
    await open();
    await wait(200);
    expect(shown()).toEqual({ last: 100, source: 'trade', field: '100' });
    expect(m.snapshots).not.toHaveBeenCalled();
});

it('沒有收過成交：不用快取的快照，重讀一次；訂閱沒中斷時再開面板直接用', async () => {
    await act(async () => { await observeMarketSnapshots([stock(code)], Promise.resolve([snap(100)])); });
    await pass(19);
    await page();
    m.snapshots.mockResolvedValueOnce([snap(105)]);
    await open();
    await wait(200);
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '105' });
    await act(async () => { root!.unmount(); });
    await open();
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '105' });
    expect(m.snapshots).toHaveBeenCalledOnce();
});

it('面板開著時斷線：成交立刻停用、價格欄不動；連上後重讀快照', async () => {
    await page();
    tick('100');
    await open();
    await wait(200);
    expect(shown()).toEqual({ last: 100, source: 'trade', field: '100' });
    FakeEventSource.last.onerror!();
    await wait(200);
    expect(shown()).toEqual({ last: null, source: null, field: '100' });
    expect(m.snapshots).not.toHaveBeenCalled(); // 還沒連上
    m.snapshots.mockImplementation(async () => [snap(103)]);
    await wait(5_000);
    await act(async () => { FakeEventSource.last.onopen!(); });
    await wait(200);
    expect(shown()).toEqual({ last: 103, source: 'snapshot', field: '100' });
});

it('重新連線後訂閱還沒送完：這之間可能漏掉成交，送完再讀一次快照', async () => {
    await page();
    registerSubscription({ code, security_type: 'STK', exchange: 'TSE', target_code: null, quote_type: 'Tick', intraday_odd: false });
    await open();
    FakeEventSource.last.onerror!();
    await wait(5_000);
    let replayed!: (r: object) => void;
    vi.mocked(apiPost).mockImplementationOnce(() => new Promise(resolve => { replayed = resolve as typeof replayed; }));
    m.snapshots.mockReset().mockResolvedValueOnce([snap(103)]).mockResolvedValueOnce([snap(104)]);
    await act(async () => { FakeEventSource.last.onopen!(); });
    await wait(200);
    expect(t.quote.last).toBe(103);
    await act(async () => { replayed({ success: true }); });
    await wait(200);
    expect(shown()).toEqual({ last: 104, source: 'snapshot', field: '103' });
    unregisterSubscription(code, 'Tick', false);
});

it('退訂後才晚到的成交也是舊的', async () => {
    const leave = await page();
    await leave();
    tick('100');
    await wait(200);
    await open(); // 直接開面板：重新訂閱之前就不能帶入
    expect(shown()).toEqual({ last: null, source: null, field: '' });
});

it('這個頁面從沒訂閱過的商品（別的裝置或上一次載入留下的訂閱）收到成交：不能帶入；自己訂閱後收到的才算', async () => {
    tick('100');
    await wait(200);
    await open();
    expect(shown()).toEqual({ last: null, source: null, field: '' });
    await wait(200);
    expect(shown()).toEqual({ last: null, source: null, field: '' });
    tick('104');
    await wait(200);
    expect(shown()).toEqual({ last: 104, source: 'trade', field: '104' });
});

it('訂閱請求還在送時收到的成交算現在的', async () => {
    let done!: (r: { success: boolean; message: string }) => void;
    vi.mocked(subscribeQuote).mockImplementationOnce(() => new Promise(resolve => { done = resolve as typeof done; }));
    offs.push(retainContractQuotes(stock(code)));
    await wait(0);
    tick('100');
    await act(async () => { done({ success: true, message: '' }); });
    await wait(200);
    await open();
    expect(shown()).toEqual({ last: 100, source: 'trade', field: '100' });
});

it('訂閱失敗的：離開後再回來，上次的快照不能帶入；看著時收到的成交照用', async () => {
    vi.mocked(subscribeQuote).mockRejectedValue(new Error('429'));
    try {
        m.snapshots.mockImplementation(async () => [snap(100)]);
        await open();
        await wait(200);
        expect(shown()).toEqual({ last: 100, source: 'snapshot', field: '100' });
        await act(async () => { root!.unmount(); });
        await pass(19);
        m.snapshots.mockImplementation(() => new Promise(() => undefined));
        await open(); // 重新訂閱之前的第一次畫面就不能用
        expect(shown()).toEqual({ last: null, source: null, field: '' });
        tick('101'); // 請求報錯但其實訂到了
        await wait(200);
        expect(shown()).toEqual({ last: 101, source: 'trade', field: '101' });
    } finally {
        vi.mocked(subscribeQuote).mockReset().mockResolvedValue({ success: true, message: '' } as never);
    }
});

it('離開時訂閱請求還在送、之後才失敗：一樣記成退訂', async () => {
    let fail!: (e: Error) => void;
    vi.mocked(subscribeQuote).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const off = retainContractQuotes(stock(code));
    await wait(0);
    off();
    fail(new Error('503'));
    await wait(RELEASE_GRACE_MS * 2);
    expect(isFeedHeld(code, 'Tick', false)).toBe(false);
});

it('快照一直沒有回應：最多等 5 秒就改帶參考價並標示；之後才到的照樣補帶', async () => {
    await comeBack();
    let answer!: (list: Snapshot[]) => void;
    m.snapshots.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await open();
    await wait(SNAPSHOT_WAIT_MS - 1);
    expect([t.fields.priceText, t.priceAwaiting]).toEqual(['', true]);
    await wait(1);
    expect([t.fields.priceText, t.priceSource, t.priceAwaiting]).toEqual(['98', 'reference', false]);
    await act(async () => { answer([snap(105)]); });
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '105' });
});

it('重新連線後別的商品一直訂不到、每 5 秒重試：這檔已經接上，快照不再作廢', async () => {
    await page();
    const body = { security_type: 'STK', exchange: 'TSE', target_code: null, quote_type: 'Tick', intraday_odd: false };
    registerSubscription({ ...body, code });
    registerSubscription({ ...body, code: 'BAD' });
    vi.mocked(apiPost).mockImplementation(async (_path, b) => ({ success: (b as { code?: string }).code !== 'BAD' }));
    try {
        await open();
        FakeEventSource.last.onerror!();
        await wait(5_000);
        m.snapshots.mockReset().mockImplementation(async () => [snap(103)]);
        await act(async () => { FakeEventSource.last.onopen!(); });
        await wait(200);
        const reads = m.snapshots.mock.calls.length;
        const posts = vi.mocked(apiPost).mock.calls.length;
        await wait(16_000);
        expect(vi.mocked(apiPost).mock.calls.length).toBeGreaterThan(posts); // 重試還在跑
        expect(m.snapshots).toHaveBeenCalledTimes(reads);
        expect(t.quote.last).toBe(103);
    } finally {
        vi.mocked(apiPost).mockReset().mockResolvedValue({ success: true });
        for (const c of [code, 'BAD']) unregisterSubscription(c, 'Tick', false);
    }
});

it('盤中零股：離開後再回來，舊的零股成交不當零股價；新的到了才有', async () => {
    const leave = retainContractQuotes(stock(code), { oddLot: true });
    await wait(0);
    tick('100.5', { intraday_odd: true });
    await wait(200);
    leave();
    await wait(RELEASE_GRACE_MS);
    await pass(19);
    await open('IntradayOdd');
    await wait(200);
    expect(shown()).toEqual({ last: null, source: null, field: '' });
    tick('104.5', { intraday_odd: true });
    await wait(200);
    expect(shown()).toMatchObject({ last: 104.5, source: 'trade' });
});

it('中斷前要的快照晚到：不蓋掉中斷後重讀的，再開面板不用重讀', async () => {
    await comeBack();
    const answers: ((list: Snapshot[]) => void)[] = [];
    m.snapshots.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
    await open();
    await wait(0);
    FakeEventSource.last.onerror!(); // 面板還開著
    await wait(5_000);
    await act(async () => { FakeEventSource.last.onopen!(); });
    await wait(200);
    expect(answers).toHaveLength(2);
    await act(async () => { answers[1]!([snap(105)]); });
    await act(async () => { answers[0]!([snap(90)]); });
    await act(async () => { root!.unmount(); });
    await open();
    await wait(0);
    expect(shown()).toEqual({ last: 105, source: 'snapshot', field: '105' });
    expect(answers).toHaveLength(2);
});
