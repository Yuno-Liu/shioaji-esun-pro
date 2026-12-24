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
    /** 訂閱成功登記的，用當初訂閱的代碼當 key；同一個實際代碼只登記一次（和 quote-ownership 一樣） */
    registered: new Map<string, { code: string; target_code: string | null; quote_type: string; intraday_odd: boolean }>(),
    resend: vi.fn(async () => undefined),
    snapshots: vi.fn(),
    contracts: new Map<string, unknown>(),
    contractFails: false,
    /** 還沒讀過的商品：ensureContract 不是馬上有 */
    uncached: new Set<string>(),
    ensure: vi.fn(),
    quota: 'left' as 'left' | 'used',
    quotaReset: null as (() => void) | null,
    notify: vi.fn(),
    sound: vi.fn(),
    needed: vi.fn(),
}));
vi.mock('../../lib/stream', () => ({
    ensureStream: () => undefined,
    getStreamStatus: () => m.status,
    subscribeStatusStore: (l: () => void) => { m.statusListeners.add(l); return () => { m.statusListeners.delete(l); }; },
    getRegisteredSubscriptions: () => [...m.registered.values()],
    onAnyTick: (l: (t: SseTick) => void) => { m.tick = l; return () => { m.tick = null; }; },
}));
vi.mock('../../lib/quote-ownership', async () => {
    const { setQuoteFeed } = await import('../../lib/book-continuity');
    return {
        retainQuote: (c: ContractInfo) => {
            m.held.push(c.code);
            const target = c.target_code || c.code;
            const shared = [...m.registered.values()].some(s => (s.target_code || s.code) === target);
            if (shared) return () => { m.held.splice(m.held.indexOf(c.code), 1); };
            if (!m.subscribeFails) m.registered.set(c.code, { code: c.code, target_code: c.target_code, quote_type: 'Tick', intraday_odd: false });
            setQuoteFeed(c, 'Tick', false, 'open');
            return () => { m.held.splice(m.held.indexOf(c.code), 1); m.registered.delete(c.code); setQuoteFeed(c, 'Tick', false, 'closed'); };
        },
        resendContractQuotes: m.resend,
    };
});
vi.mock('../../lib/shioaji', () => ({ fetchSnapshots: m.snapshots }));
vi.mock('../../lib/contracts-cache', () => ({
    ensureContract: m.ensure,
    getCachedContract: (code: string) => (m.uncached.has(code) ? undefined : m.contracts.get(code)),
}));
vi.mock('../../lib/quote-quota', async importOriginal => {
    const real = await importOriginal<typeof import('../../lib/quote-quota')>();
    return {
        ...real,
        confirmEmpty: async <T,>(answer: Promise<T>, isEmpty: (v: T) => boolean) => {
            const value = await answer;
            if (isEmpty(value) && m.quota === 'used') throw new real.EmptyAnswerError('used');
            return value;
        },
        onQuotaReset: (run: () => void) => { m.quotaReset = run; return () => { m.quotaReset = null; }; },
    };
});
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('./fill-audio', () => ({ playAlertSound: m.sound, setAlertSoundNeeded: m.needed }));

import { markOldFrame, noteAllFeedsBroken, noteFeedReplayed, setQuoteFeed } from '../../lib/book-continuity';
import { claimFired, createAlert, getAlerts, removeAlert, type AlertDraft } from './price-alerts';
import { CHECK_RETRY_MS, getAlertWatchStates, LOOKUP_TIMEOUT_MS, MAINTAIN_MS, OPEN_WAIT_MS, QUIET_MS, startPriceAlertWatch } from './price-alert-watch';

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
    m.uncached.clear();
    m.quota = 'left';
    m.quotaReset = null;
    m.ensure.mockReset().mockImplementation(async (code: string) => {
        if (m.contractFails) throw new Error('500');
        m.uncached.delete(code);
        return m.contracts.get(code);
    });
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
        m.uncached.add('2330');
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
    it('訂閱一直失敗、商品一直讀不到：越試越慢', async () => {
        m.subscribeFails = true;
        m.uncached.add('2317');
        m.ensure.mockImplementation(async (code: string) => { if (code === '2317') throw Object.assign(new Error('500'), { status: 500 }); return m.contracts.get(code); });
        await createAlert(draft());
        await createAlert(draft({ code: '2317' }));
        await start();
        await run(30 * 60_000);
        const lookups = () => m.ensure.mock.calls.filter(c => c[0] === '2317').length;
        const [resends, asked] = [m.resend.mock.calls.length, lookups()];
        expect(resends).toBeGreaterThan(3);
        expect(resends).toBeLessThan(12); // 每 15 秒一次的話是 120 次
        expect(asked).toBeGreaterThan(3);
        expect(asked).toBeLessThan(12);
        await run(30 * 60_000);
        expect(m.resend.mock.calls.length - resends).toBeLessThanOrEqual(4);
        expect(lookups() - asked).toBeLessThanOrEqual(4);
        expect([...getAlertWatchStates().values()]).toEqual(['failed', 'failed']);
    });
    it('連續月份和實際月份共用同一份訂閱：算在提醒中，不重送訂閱', async () => {
        const fut = { security_type: 'FUT', exchange: 'TAIFEX', root: 'TXF', category: 'TXF', underlying_kind: 'I', tick: 1 };
        m.contracts.set('TXFR1', contract('TXFR1', { ...fut, target_code: 'TXFA7' }));
        // 交易頁先訂了 TXFA7
        m.registered.set('TXFA7', { code: 'TXFA7', target_code: null, quote_type: 'Tick', intraday_odd: false });
        setQuoteFeed({ code: 'TXFA7', target_code: null }, 'Tick', false, 'open');
        await createAlert(draft({ code: 'TXFR1', type: 'FUT', level: 24000 }));
        await start();
        await run(MAINTAIN_MS * 3);
        expect(getAlertWatchStates().get('TXFR1')).toBe('watching');
        expect(m.resend).not.toHaveBeenCalled();
        setQuoteFeed({ code: 'TXFA7', target_code: null }, 'Tick', false, 'closed');
    });
    it('查無商品（404）：標成已失效，不再查；別的畫面又讀到時恢復', async () => {
        m.uncached.add('2330');
        m.ensure.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }));
        await createAlert(draft());
        await start();
        expect(getAlertWatchStates().get('2330')).toBe('gone');
        await run(MAINTAIN_MS * 20);
        visibility('hidden');
        visibility('visible');
        await run(MAINTAIN_MS * 2);
        expect(m.ensure).toHaveBeenCalledOnce();
        expect(m.held).toEqual([]);
        expect(getAlerts()).toHaveLength(1);
        m.uncached.clear();
        m.ensure.mockImplementation(async (code: string) => m.contracts.get(code));
        await run(MAINTAIN_MS + 3_000);
        expect(getAlertWatchStates().get('2330')).toBe('watching');
    });
    it('App 開著時過了最後交易日：放掉訂閱，標成已失效，不再查', async () => {
        const opt = { security_type: 'OPT', exchange: 'TAIFEX', root: 'TXO', category: 'TXO', underlying_kind: 'I', tick: 1, last_trading_date: '2026-12-24' };
        m.contracts.set('TXO23000L6', contract('TXO23000L6', opt));
        await createAlert(draft({ code: 'TXO23000L6', type: 'OPT' }));
        await start();
        expect(getAlertWatchStates().get('TXO23000L6')).toBe('watching');
        vi.setSystemTime(Date.parse('2026-12-25T10:00:00+08:00'));
        await run(MAINTAIN_MS * 2);
        expect(getAlertWatchStates().get('TXO23000L6')).toBe('gone');
        expect(m.held).toEqual([]);
        const calls = [m.snapshots.mock.calls.length, m.ensure.mock.calls.length];
        await run(QUIET_MS * 3);
        expect([m.snapshots.mock.calls.length, m.ensure.mock.calls.length]).toEqual(calls);
    });
    it('第一檔的商品資料一直沒回應：其他檔照樣訂閱、補查', async () => {
        m.uncached.add('2330');
        m.ensure.mockImplementation((code: string) => (code === '2330' ? new Promise(() => undefined) : Promise.resolve(m.contracts.get(code))));
        m.snapshots.mockImplementation(async (list: { code: string }[]) => list.map(c => snap(603, { code: c.code })));
        await createAlert(draft());
        await createAlert(draft({ code: '2317' }));
        await start();
        expect(m.held).toEqual(['2317']);
        expect(getAlertWatchStates().get('2330')).toBe('waiting');
        await run(OPEN_WAIT_MS);
        expect(m.notify.mock.calls[0]![0].alerts).toMatchObject([{ code: '2317' }]);
        await run(LOOKUP_TIMEOUT_MS);
        expect(getAlertWatchStates().get('2330')).toBe('failed');
    });
    it('連續幾次讀不到商品後，別的畫面讀到了：不等重試時間就開始看', async () => {
        m.contractFails = true;
        m.uncached.add('2330');
        await createAlert(draft());
        await start();
        await run(6 * 60_000);
        expect(getAlertWatchStates().get('2330')).toBe('failed');
        const calls = m.ensure.mock.calls.length;
        await run(MAINTAIN_MS * 2);
        expect(m.ensure).toHaveBeenCalledTimes(calls); // 還在等重試時間
        m.contractFails = false;
        m.uncached.clear();
        await run(MAINTAIN_MS + 2_000);
        expect(getAlertWatchStates().get('2330')).toBe('watching');
    });
    it('回到前景時商品資料還在讀、結果沒讀到：重試時間從頭算起', async () => {
        m.contractFails = true;
        m.uncached.add('2330');
        await createAlert(draft());
        await start();
        await run(5 * 60_000);
        const before = m.ensure.mock.calls.length;
        m.ensure.mockImplementation(() => new Promise(() => undefined));
        for (let i = 0; i < 600 && m.ensure.mock.calls.length === before; i++) await run(1_000);
        const calls = m.ensure.mock.calls.length;
        expect(calls).toBe(before + 1);
        visibility('hidden');
        visibility('visible');
        await run(LOOKUP_TIMEOUT_MS + CHECK_RETRY_MS + MAINTAIN_MS);
        expect(m.ensure.mock.calls.length).toBe(calls + 1);
    });
    it('沒有連線時不說在提醒中', async () => {
        m.status = 'down';
        await createAlert(draft());
        await start();
        expect(getAlertWatchStates().get('2330')).toBe('waiting');
        expect(m.snapshots).not.toHaveBeenCalled();
    });
});

describe('重新連上後還沒重新訂閱成功（book-continuity 是真的）', () => {
    const state = (code = '2330') => getAlertWatchStates().get(code);
    const status = (s: string) => { m.status = s; noteAllFeedsBroken(); m.statusListeners.forEach(l => l()); };
    /** 斷線 3 秒又連上；訂閱都還登記著（和 stream 一樣），還沒重新訂閱 */
    const reconnect = async () => { status('down'); await run(3_000); status('live'); await run(5_000); };
    const replayed = (code: string) => noteFeedReplayed({ code, target_code: null, quote_type: 'Tick', intraday_odd: false });

    it('其中一檔一直沒接回來：快照查得到也不說在提醒中，接回來才說', async () => {
        await createAlert(draft());
        await createAlert(draft({ code: '2317' }));
        await start();
        expect([state(), state('2317')]).toEqual(['watching', 'watching']);
        m.snapshots.mockClear();
        await reconnect();
        replayed('2317');
        for (let i = 0; i < 20; i++) { await run(MAINTAIN_MS); expect([state(), state('2317')]).toEqual(['waiting', 'watching']); }
        expect(m.snapshots).toHaveBeenCalled();
        // 五檔接回來了不算
        noteFeedReplayed({ code: '2330', target_code: null, quote_type: 'BidAsk', intraday_odd: false });
        expect(state()).toBe('waiting');
        replayed('2330');
        expect(state()).toBe('watching');
    });
    it('快照也查不到：一樣是還沒在提醒，不是「提醒中，還沒查到」', async () => {
        await createAlert(draft());
        await start();
        m.snapshots.mockResolvedValue([]);
        await reconnect();
        await run(60_000);
        expect(state()).toBe('waiting');
        replayed('2330');
        expect(state()).toBe('unchecked');
    });
    it('連線沒斷、伺服器維護：也要等重新訂閱成功', async () => {
        await createAlert(draft());
        await start();
        noteAllFeedsBroken();
        expect(state()).toBe('waiting');
        replayed('2330');
        expect(state()).toBe('watching');
    });
    it('收到中斷之後的成交就算接回來；中斷之前的成交不算', async () => {
        await createAlert(draft());
        await start();
        await reconnect();
        tick(597, { time: '10:00:01' });
        expect(state()).toBe('waiting');
        tick(597);
        expect(state()).toBe('watching');
        status('down');
        status('live');
        expect(state()).toBe('waiting');
    });
    it('還沒接回來時才設的提醒，商品是別的畫面在看的：也不說在提醒中', async () => {
        m.registered.set('2317', { code: '2317', target_code: null, quote_type: 'Tick', intraday_odd: false });
        setQuoteFeed({ code: '2317', target_code: null }, 'Tick', false, 'open');
        await createAlert(draft());
        await start();
        await reconnect();
        replayed('2330');
        await createAlert(draft({ code: '2317' }));
        await run(5_000);
        expect([state(), state('2317')]).toEqual(['watching', 'waiting']);
        replayed('2317');
        expect(state('2317')).toBe('watching');
        setQuoteFeed({ code: '2317', target_code: null }, 'Tick', false, 'closed');
    });
    it('連續月份：用實際月份的訂閱判斷', async () => {
        const fut = { security_type: 'FUT', exchange: 'TAIFEX', root: 'TXF', category: 'TXF', underlying_kind: 'I', tick: 1 };
        m.contracts.set('TXFR1', contract('TXFR1', { ...fut, target_code: 'TXFA7' }));
        await createAlert(draft({ code: 'TXFR1', type: 'FUT', level: 24000 }));
        await start();
        await reconnect();
        expect(state('TXFR1')).toBe('waiting');
        noteFeedReplayed({ code: 'TXFR1', target_code: 'TXFA7', quote_type: 'Tick', intraday_odd: false });
        expect(state('TXFR1')).not.toBe('waiting');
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
    it('快照回空的：不算查過，寫出來並再試；越試越慢', async () => {
        m.snapshots.mockResolvedValue([]);
        await createAlert(draft());
        await start();
        expect(getAlertWatchStates().get('2330')).toBe('unchecked');
        for (let i = 0; i < 30; i++) { tick(597); await run(60_000); }
        expect(m.snapshots.mock.calls.length).toBeGreaterThan(3);
        expect(m.snapshots.mock.calls.length).toBeLessThan(12);
        expect(getAlertWatchStates().get('2330')).toBe('unchecked');
        m.snapshots.mockImplementation(async () => [snap(597, { high: 604 })]);
        for (let i = 0; i < 11; i++) { tick(597); await run(60_000); }
        expect(m.notify.mock.calls[0]![0].body).toContain('離開期間曾到價（604）');
    });
    it('快照少了一檔：只有那一檔不算查過', async () => {
        m.snapshots.mockImplementation(async (list: { code: string }[]) => list.filter(c => c.code !== '2317').map(c => snap(597, { code: c.code })));
        await createAlert(draft());
        await createAlert(draft({ code: '2317' }));
        await start();
        expect([getAlertWatchStates().get('2330'), getAlertWatchStates().get('2317')]).toEqual(['watching', 'unchecked']);
        m.snapshots.mockClear().mockImplementation(async () => [snap(603, { code: '2317' })]);
        await run(CHECK_RETRY_MS + 1_000);
        expect(m.snapshots.mock.calls.map(c => c[0].map((x: ContractInfo) => x.code))).toEqual([['2317']]);
        expect(m.notify.mock.calls[0]![0].alerts).toMatchObject([{ code: '2317' }]);
    });
    it('查詢流量用完：不再查，寫出來；恢復後再查', async () => {
        m.quota = 'used';
        m.snapshots.mockResolvedValue([]);
        await createAlert(draft());
        await start();
        await run(20 * 60_000);
        expect(m.snapshots).toHaveBeenCalledOnce();
        expect(getAlertWatchStates().get('2330')).toBe('unchecked');
        // 等恢復的期間才設的，也還沒查過
        await createAlert(draft({ code: '2317' }));
        await run(2_000);
        expect(getAlertWatchStates().get('2317')).toBe('unchecked');
        m.quota = 'left';
        m.snapshots.mockImplementation(async (list: { code: string }[]) => list.map(c => snap(603, { code: c.code })));
        m.quotaReset!();
        await run(5_000);
        expect(m.notify.mock.calls[0]![0].alerts).toHaveLength(2);
    });
    it('補查還沒回來就又離開、回來：再查一次', async () => {
        await createAlert(draft());
        let answer!: (list: Snapshot[]) => void;
        m.snapshots.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
        await start();
        visibility('hidden');
        await run(3_000);
        visibility('visible');
        m.snapshots.mockImplementation(async () => [snap(603)]);
        answer([snap(597)]);
        await run(5_000);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
        expect(m.notify).toHaveBeenCalledOnce();
    });
    it.each([['查得到', false], ['查不到', true]])('好幾檔先後安靜下來（%s）：合起來 3 分鐘最多查一次', async (_n, fails) => {
        const codes = ['2330', '2317', '2454', '2303'];
        for (const code of codes) await createAlert(draft({ code }));
        await start();
        // 四檔最後一筆成交各差 20 秒
        for (const code of codes) { tick(597, { code }); await run(20_000); }
        const asked: number[] = [];
        m.snapshots.mockClear().mockImplementation(async (list: { code: string }[]) => {
            asked.push(Date.now());
            if (fails) throw new Error('500');
            return list.map(c => snap(597, { code: c.code }));
        });
        await run(30 * 60_000);
        expect(asked.length).toBeGreaterThan(1);
        for (let i = 1; i < asked.length; i++) expect(asked[i]! - asked[i - 1]!).toBeGreaterThanOrEqual(QUIET_MS);
        if (fails) expect(asked.length).toBeLessThan(6); // 3、6、10、10 分鐘
    });
    it('股票 13:30 收盤後不再定時查', async () => {
        vi.setSystemTime(Date.parse('2026-12-24T13:20:00+08:00'));
        await createAlert(draft());
        await start();
        await run(10 * 60_000);
        const calls = m.snapshots.mock.calls.length;
        expect(calls).toBeGreaterThan(1);
        await run(40 * 60_000);
        expect(m.snapshots).toHaveBeenCalledTimes(calls);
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
