// 委託列的現價與改價面板的市價鍵：真的 stream、quote-ownership、use-paced-quote、use-live-snapshot 一起跑，只替換網路。
// 訂閱中斷過、上一個時段的價一律不給；委託列只訂成交、更新較慢；零股只看零股。
import { createElement, Fragment } from 'react';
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
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async (code: string) => stock(code) }));

import { RELEASE_GRACE_MS } from '../../lib/quote-ownership';
import { subscribeQuote } from '../../lib/shioaji';
import { ensureStream } from '../../lib/stream';
import { ROW_PRICE_MS, useLivePrices, type LivePrices } from './use-live-prices';
import { SNAPSHOT_WAIT_MS } from './use-live-snapshot';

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
let code = '';
let serial = 5000;
const now = () => new Date(Date.now() + 8 * 3600_000).toISOString();
const stamp = () => ({ code, date: now().slice(0, 10).replaceAll('-', '/'), time: `${now().slice(11, 19)}.000000` });
const tick = (close: string, extra: object = {}) => send('tick_stk', { ...stamp(), close, volume: 1, total_volume: 1, ...extra });
const book = (bid: string[], ask: string[]) => send('bidask_stk', { ...stamp(), bid_price: bid, bid_volume: bid.map(() => 1), ask_price: ask, ask_volume: ask.map(() => 1) });
const snap = (close: number, datetime = `${now().slice(0, 10)} ${now().slice(11, 19)}`): Snapshot => ({ code, close, datetime }) as unknown as Snapshot;

let root: ReactTestRenderer | undefined;
let p!: LivePrices;
let renders = 0;
async function open(options?: { oddLot?: boolean; tickOnly?: boolean }, copies = 1) {
    const contract = stock(code);
    function Probe() { p = useLivePrices(contract, options); renders++; return null; }
    await act(async () => { root = create(createElement(Fragment, null, ...Array.from({ length: copies }, (_, i) => createElement(Probe, { key: i })))); });
    await wait(0);
}
async function close() { await act(async () => { root?.unmount(); }); root = undefined; await wait(RELEASE_GRACE_MS); }
const subscribed = () => vi.mocked(subscribeQuote).mock.calls.filter(([c]) => c.code === code).map(([, type, o]) => `${type}${(o as { oddLot?: boolean } | undefined)?.oddLot ? ':odd' : ''}`);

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
});
afterEach(close);
afterAll(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('改價面板：離開後再打開，之前的成交與五檔不算現在的價，等新的到達', async () => {
    await open();
    tick('100');
    book(['0', '99.9'], ['100.5']); // 第一檔是市價單（價格 0）時跳過
    await wait(200);
    expect(p).toEqual({ last: 100, bid1: 99.9, ask1: 100.5 });
    await close();
    await wait(60_000);
    await open();
    await wait(200);
    expect(p).toEqual({ last: null, bid1: null, ask1: null });
    tick('101');
    await wait(200);
    expect(p).toEqual({ last: 101, bid1: null, ask1: null });
    book(['100.5'], ['101']);
    await wait(200);
    expect(p).toEqual({ last: 101, bid1: 100.5, ask1: 101 });
});

it('試撮的揭示價不是成交', async () => {
    await open();
    tick('100');
    await wait(200);
    tick('104', { simtrade: true });
    await wait(200);
    expect(p.last).toBe(100);
});

it('委託列：只訂成交；同一檔好幾筆只讀一次快照', async () => {
    m.snapshots.mockImplementation(async () => [snap(102)]);
    await open({ tickOnly: true }, 3);
    await wait(200);
    expect(subscribed()).toEqual(['Tick']);
    expect(m.snapshots).toHaveBeenCalledOnce();
    expect(p).toEqual({ last: 102, bid1: null, ask1: null });
});

it('快照請求卡住：期限內共用，之後重新開啟會再讀；舊的晚到也不蓋掉新的', async () => {
    let late!: (list: Snapshot[]) => void;
    m.snapshots.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    const reopen = async () => { // 訂閱沒有斷過（tradeFeedEpoch 不變）
        await act(async () => { root!.unmount(); });
        await open({ tickOnly: true });
    };
    await open({ tickOnly: true });
    await reopen();
    expect(m.snapshots).toHaveBeenCalledOnce();
    await wait(SNAPSHOT_WAIT_MS);
    expect(p.last).toBeNull();
    m.snapshots.mockImplementation(async () => [snap(102)]);
    const stuck = root!;
    await open({ tickOnly: true });
    await wait(200);
    expect(m.snapshots).toHaveBeenCalledTimes(2);
    expect(p.last).toBe(102);
    await act(async () => { late([snap(99)]); });
    await wait(200);
    expect(p.last).toBe(102);
    await reopen();
    expect(p.last).toBe(102);
    await act(async () => { stuck.unmount(); });
});

it('委託列：每 50 ms 一筆成交，一秒最多重繪約 2 次，停下後顯示最後一筆', async () => {
    await open({ tickOnly: true });
    tick('100');
    await wait(ROW_PRICE_MS);
    const before = renders;
    for (let i = 1; i <= 40; i++) { tick(String(100 + i / 10)); await wait(50); }
    expect(renders - before).toBeLessThanOrEqual(2_000 / ROW_PRICE_MS + 1);
    await wait(ROW_PRICE_MS);
    expect(p.last).toBe(104);
});

it('盤中零股只看零股成交，不讀整股快照', async () => {
    await open({ tickOnly: true, oddLot: true });
    tick('100');
    await wait(ROW_PRICE_MS);
    expect(p.last).toBeNull();
    expect(subscribed()).toEqual(['Tick:odd']);
    expect(m.snapshots).not.toHaveBeenCalled();
    tick('100.5', { intraday_odd: true });
    await wait(ROW_PRICE_MS);
    expect(p.last).toBe(100.5);
});

it('應該開盤了卻只有上一個時段的快照（例如國定假日）：不給', async () => {
    m.snapshots.mockImplementation(async () => [snap(102, '2026-12-23 13:30:00')]);
    await open({ tickOnly: true });
    await wait(200);
    expect(m.snapshots).toHaveBeenCalledOnce();
    expect(p.last).toBeNull();
});
