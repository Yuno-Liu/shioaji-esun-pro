// 到價提醒的監看：只訂有提醒的商品、只看真實的即時成交、斷線與回到前景用一次合併快照補查、每則只通知一次、好幾則一起一聲
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot, SseTick } from '../../lib/types/market';

const m = vi.hoisted(() => ({
    status: 'live',
    statusListeners: new Set<() => void>(),
    tick: null as ((t: SseTick) => void) | null,
    held: [] as string[],
    subscribeFails: false,
    registered: new Set<string>(),
    resend: vi.fn(async () => undefined),
    snapshots: vi.fn(),
    contracts: new Map<string, unknown>(),
    contractFails: false,
    notify: vi.fn(),
    sound: vi.fn(),
    needed: vi.fn(),
}));
vi.mock('../../lib/stream', () => ({
    ensureStream: () => undefined,
    getStreamStatus: () => m.status,
    subscribeStatusStore: (l: () => void) => { m.statusListeners.add(l); return () => { m.statusListeners.delete(l); }; },
    getRegisteredSubscription: (code: string) => (m.registered.has(code) ? {} : undefined),
    onAnyTick: (l: (t: SseTick) => void) => { m.tick = l; return () => { m.tick = null; }; },
}));
vi.mock('../../lib/quote-ownership', async () => {
    const { setQuoteFeed } = await import('../../lib/book-continuity');
    return {
        retainQuote: (c: ContractInfo) => {
            m.held.push(c.code);
            if (!m.subscribeFails) m.registered.add(c.code);
            setQuoteFeed(c, 'Tick', false, 'open');
            return () => { m.held.splice(m.held.indexOf(c.code), 1); m.registered.delete(c.code); setQuoteFeed(c, 'Tick', false, 'closed'); };
        },
        resendContractQuotes: m.resend,
    };
});
vi.mock('../../lib/shioaji', () => ({ fetchSnapshots: m.snapshots }));
vi.mock('../../lib/contracts-cache', () => ({
    ensureContract: async (code: string) => { if (m.contractFails) throw new Error('404'); return m.contracts.get(code); },
    getCachedContract: (code: string) => m.contracts.get(code),
}));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('./fill-audio', () => ({ playAlertSound: m.sound, setAlertSoundNeeded: m.needed }));

import { markOldFrame, noteAllFeedsBroken } from '../../lib/book-continuity';
import { claimFired, createAlert, getAlerts, removeAlert, type AlertDraft } from './price-alerts';
import { CHECK_RETRY_MS, getAlertWatchStates, MAINTAIN_MS, QUIET_MS, startPriceAlertWatch } from './price-alert-watch';

const NOW = Date.parse('2026-12-24T10:00:00+08:00');
const contract = (code: string, over = {}) => ({ code, name: code, security_type: 'STK', exchange: 'TSE', target_code: null, reference: 590, limit_up: 649, limit_down: 531, update_date: '2026/12/24', ...over });
const draft = (over: Partial<AlertDraft> = {}): AlertDraft => ({ code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, seen: { key: String(Date.parse('2026-12-24T09:00:00+08:00')), high: 598, low: 585 }, ...over });
const clock = () => new Date(Date.now() + 8 * 3600_000).toISOString();
const tick = (close: number, over: Partial<SseTick> = {}) => m.tick!({ code: '2330', date: clock().slice(0, 10).replaceAll('-', '/'), time: clock().slice(11, 19), close: String(close), high: '598', low: '585', price_chg: String(close - 590), simtrade: false, intraday_odd: false, ...over } as SseTick);
const snap = (close: number, over: Partial<Snapshot> = {}) => ({ code: '2330', datetime: `${clock().slice(0, 19)}`, close, high: 598, low: 585, change_price: close - 590, ...over }) as Snapshot;
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let data: Map<string, string>;
let doc: EventTarget & { visibilityState: string };
let stop: (() => void) | undefined;
const visibility = (state: 'visible' | 'hidden') => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); };

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    data = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } });
    vi.stubGlobal('navigator', {});
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    m.status = 'live';
    m.held = [];
    m.registered.clear();
    m.subscribeFails = m.contractFails = false;
    m.contracts = new Map(['2330', '2317', '2454', '2303'].map(c => [c, contract(c)]));
    m.snapshots.mockReset().mockImplementation(async (list: { code: string }[]) => list.map(c => snap(597, { code: c.code })));
    for (const f of [m.notify, m.sound, m.needed, m.resend]) f.mockClear();
});
afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});
const start = async () => { stop = startPriceAlertWatch(); await run(2_000); };

describe('訂閱', () => {
    it('沒有提醒不訂閱、不查；有提醒才訂，刪掉就放掉', async () => {
        await start();
        expect(m.held).toEqual([]);
        expect(m.snapshots).not.toHaveBeenCalled();
        await createAlert(draft());
        await createAlert(draft({ level: 610 }));
        await run(2_000);
        expect(m.held).toEqual(['2330']);
        expect(getAlertWatchStates().get('2330')).toBe('watching');
        for (const a of getAlerts()) await removeAlert(a.id);
        expect(m.held).toEqual([]);
        expect(m.needed).toHaveBeenLastCalledWith(false);
    });
    it('好幾檔一起開始：慢慢訂、合併成一次快照', async () => {
        for (const code of ['2330', '2317', '2454']) await createAlert(draft({ code }));
        stop = startPriceAlertWatch();
        await run(160);
        expect(m.held).toHaveLength(1);
        await run(3_000);
        expect(m.held).toHaveLength(3);
        expect(m.snapshots).toHaveBeenCalledOnce();
        expect(m.snapshots.mock.calls[0]![0]).toHaveLength(3);
    });
    it('商品讀不到、訂閱失敗：標示出來並重試', async () => {
        m.contractFails = true;
        await createAlert(draft());
        await start();
        expect(getAlertWatchStates().get('2330')).toBe('failed');
        m.contractFails = false;
        m.subscribeFails = true;
        await run(MAINTAIN_MS + 1_000);
        expect(getAlertWatchStates().get('2330')).toBe('failed');
        await run(MAINTAIN_MS);
        expect(m.resend).toHaveBeenCalled();
    });
    it('沒有連線時不說在提醒中', async () => {
        m.status = 'down';
        await createAlert(draft());
        await start();
        expect(getAlertWatchStates().get('2330')).toBe('waiting');
        expect(m.snapshots).not.toHaveBeenCalled();
    });
});

describe('即時成交', () => {
    beforeEach(async () => { await createAlert(draft()); await start(); });
    it('到價通知一次、響一聲，並先存成已通知', async () => {
        m.notify.mockImplementationOnce(() => { expect(getAlerts()[0]!.state).toBe('fired'); });
        tick(599);
        await run(500);
        expect(m.notify).not.toHaveBeenCalled();
        for (let i = 0; i < 20; i++) tick(601);
        await run(5_000);
        tick(602);
        await run(5_000);
        expect(m.notify).toHaveBeenCalledOnce();
        expect(m.notify.mock.calls[0]![0]).toMatchObject({ kind: 'info', title: '到價提醒：台積電 2330', alerts: [{ code: '2330' }] });
        expect(m.sound).toHaveBeenCalledOnce();
        expect(m.held).toEqual([]);
    });
    it.each([
        ['試撮', { simtrade: true }], ['零股', { intraday_odd: true }], ['前一個交易日的', { date: '2026/12/23' }],
    ])('%s成交不算', async (_n, over) => {
        tick(601, over);
        await run(5_000);
        expect(m.notify).not.toHaveBeenCalled();
    });
    it('訂閱中斷前的成交不算', async () => {
        const old = { code: '2330', date: '2026/12/24', time: '10:00:00', close: '601', high: '601', low: '585' } as SseTick;
        markOldFrame(old);
        m.tick!(old);
        await run(5_000);
        expect(m.notify).not.toHaveBeenCalled();
    });
    it('別的分頁先通知了：這裡不再通知', async () => {
        const id = getAlerts()[0]!.id;
        tick(601);
        await claimFired([{ id, price: 601, how: 'live' }]);
        await run(5_000);
        expect(m.notify).not.toHaveBeenCalled();
        expect(m.sound).not.toHaveBeenCalled();
    });
    it('頁面在背景：先不通知，回到前景才通知一次', async () => {
        visibility('hidden');
        tick(601);
        await run(10_000);
        expect(m.notify).not.toHaveBeenCalled();
        expect(getAlerts()[0]!.state).toBe('active');
        visibility('visible');
        await run(10_000);
        expect(m.notify).toHaveBeenCalledOnce();
        expect(m.notify.mock.calls[0]![0].body).toContain('離開期間曾到價');
    });
});

it('漲跌幅：跌到也算，用成交自己的參考價', async () => {
    await createAlert(draft({ kind: 'change', level: 3 }));
    await start();
    tick(575);
    await run(1_000);
    expect(m.notify).not.toHaveBeenCalled();
    tick(572);
    await run(1_000);
    expect(m.notify).toHaveBeenCalledOnce();
});

it('好幾檔一起到：一則通知、一聲', async () => {
    for (const code of ['2330', '2317', '2454']) await createAlert(draft({ code }));
    await start();
    for (const code of ['2330', '2317', '2454']) tick(601, { code });
    await run(5_000);
    expect(m.notify).toHaveBeenCalledOnce();
    expect(m.notify.mock.calls[0]![0].alerts).toHaveLength(3);
    expect(m.sound).toHaveBeenCalledOnce();
});

describe('補查', () => {
    it('打開 App 時已超過：已到價', async () => {
        m.snapshots.mockImplementation(async () => [snap(603, { high: 604 })]);
        await createAlert(draft());
        await start();
        expect(m.notify).toHaveBeenCalledOnce();
        expect(m.notify.mock.calls[0]![0].body).toContain('已到價，現價 603');
    });
    it('現在沒到、但離開期間的新高到過：離開期間曾到價', async () => {
        m.snapshots.mockImplementation(async () => [snap(597, { high: 604 })]);
        await createAlert(draft());
        await start();
        expect(m.notify.mock.calls[0]![0].body).toContain('離開期間曾到價（604）');
    });
    it('設定前就有的高點、前一個交易日的快照、開盤前：都不通知', async () => {
        m.snapshots.mockImplementation(async () => [snap(597, { high: 604 })]);
        await createAlert(draft({ seen: { ...draft().seen!, high: 604 } }));
        await start();
        stop!();
        m.snapshots.mockImplementation(async () => [snap(620, { high: 620, datetime: '2026-12-23T13:30:00' })]);
        await start();
        stop!();
        vi.setSystemTime(Date.parse('2026-12-25T08:50:00+08:00'));
        m.snapshots.mockImplementation(async () => [snap(620, { high: 620 })]);
        await start();
        expect(m.notify).not.toHaveBeenCalled();
        expect(getAlerts()[0]!.state).toBe('active');
    });
    it('斷線又連上、回到前景各補查一次；沒中斷不重查', async () => {
        await createAlert(draft());
        await start();
        await run(60_000);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        noteAllFeedsBroken();
        await run(5_000);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
        visibility('hidden');
        await run(60_000);
        visibility('visible');
        await run(5_000);
        expect(m.snapshots).toHaveBeenCalledTimes(3);
    });
    it('讀不到快照：稍後再試，不當成沒到價', async () => {
        m.snapshots.mockRejectedValueOnce(new Error('500')).mockImplementation(async () => [snap(603)]);
        await createAlert(draft());
        await start();
        expect(m.notify).not.toHaveBeenCalled();
        await run(CHECK_RETRY_MS + 1_000);
        expect(m.notify).toHaveBeenCalledOnce();
    });
    it('很久沒有成交時補查；快照有更新的成交就重新訂閱', async () => {
        await createAlert(draft());
        await start();
        await run(QUIET_MS + MAINTAIN_MS * 2);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
        expect(m.resend).toHaveBeenCalledOnce();
    });
    it('收盤後不再定時查', async () => {
        vi.setSystemTime(Date.parse('2026-12-24T18:00:00+08:00'));
        m.snapshots.mockImplementation(async () => [snap(597, { datetime: '2026-12-24T13:30:00' })]);
        await createAlert(draft());
        await start();
        await run(QUIET_MS * 3);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
    });
    it('連續月份換月：改訂新的月份', async () => {
        const fut = { security_type: 'FUT', exchange: 'TAIFEX', root: 'TXF', category: 'TXF', underlying_kind: 'I', tick: 1 };
        m.contracts.set('TXFR1', contract('TXFR1', { ...fut, target_code: 'TXFL6' }));
        m.snapshots.mockResolvedValue([]);
        await createAlert(draft({ code: 'TXFR1', type: 'FUT', level: 24000 }));
        await start();
        m.contracts.set('TXFR1', contract('TXFR1', { ...fut, target_code: 'TXFA7' }));
        await run(MAINTAIN_MS + 1_000);
        tick(24010, { code: 'TXFA7' });
        await run(1_000);
        expect(m.notify).toHaveBeenCalledOnce();
    });
});
