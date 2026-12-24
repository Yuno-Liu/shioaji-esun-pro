// T 字報價的行情（以真的 lib/quote-ownership 與 lib/book-continuity，只替換 HTTP 與 SSE）：
// - 同時最多 24 筆、只訂五檔、一筆一筆隔開送；換範圍時前一批真的退訂後才補新的；離開、收盤全部放掉。
// - 訂閱失敗：停下來、說明、保留快照，不一直重送；重試與重新連線才再訂。
// - 快照：合併成一次、最快 10 秒一次；失敗越隔越久；收盤後不再讀。
// - 即時的條件：斷線、試撮、別的裝置退訂時不當即時。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase, ContractInfo } from '../../../lib/types/contract';
import type { Snapshot } from '../../../lib/types/market';
import { janContracts } from './chain-test-data';

const m = vi.hoisted(() => ({
    status: 'live',
    statusListeners: new Set<() => void>(),
    quotes: new Map<string, { bidask?: unknown }>(),
    quoteListeners: new Map<string, Set<() => void>>(),
    registry: new Map<string, Record<string, unknown>>(),
    broker: new Set<string>(),
    peak: 0,
    calls: [] as { code: string; type: string; at: number }[],
    fails: false,
    hang: false,
    hung: [] as (() => void)[],
    unsubscribed: 0,
    traffic: [] as number[],
    snapshots: vi.fn(),
    quota: 'left',
    quotaReset: null as (() => void) | null,
}));
vi.mock('../../../lib/stream', () => ({
    getStreamStatus: () => m.status,
    isStreamOwner: () => true,
    subscribeStreamOwner: () => () => undefined,
    subscribeStatusStore: (l: () => void) => { m.statusListeners.add(l); return () => { m.statusListeners.delete(l); }; },
    withStreamTimeout: (p: Promise<unknown>) => p,
    getQuote: (code: string) => m.quotes.get(code),
    subscribeQuoteStore: (code: string, l: () => void) => {
        const set = m.quoteListeners.get(code) ?? new Set();
        m.quoteListeners.set(code, set.add(l));
        return () => { set.delete(l); };
    },
    getRegisteredSubscriptions: () => [...m.registry.values()],
    registerCodeAlias: () => undefined,
}));
vi.mock('../../../lib/shioaji', () => ({
    fetchSnapshots: m.snapshots,
    subscribeQuote: async (c: ContractBase, type: string) => {
        m.calls.push({ code: c.code, type, at: Date.now() });
        m.traffic.push(Date.now());
        if (m.hang) return new Promise((_, reject) => { m.hung.push(() => reject(new Error('late'))); });
        await new Promise(resolve => setTimeout(resolve, 30));
        if (m.fails) throw new Error('429');
        m.broker.add(c.code);
        m.peak = Math.max(m.peak, m.broker.size);
        m.registry.set(c.code, { code: c.code, quote_type: type, intraday_odd: false });
        return undefined;
    },
    unsubscribeQuote: async (c: ContractBase) => {
        await new Promise(resolve => setTimeout(resolve, 30));
        m.unsubscribed++;
        m.traffic.push(Date.now());
        m.broker.delete(c.code);
        m.registry.delete(c.code);
    },
}));
vi.mock('../../../lib/quote-quota', async importOriginal => {
    const real = await importOriginal<typeof import('../../../lib/quote-quota')>();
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

import { markOldFrame, noteAllFeedsBroken } from '../../../lib/book-continuity';
import { createChainFeed, MAX_SUBS, SNAPSHOT_GAP_MS, SUB_GAP_MS, type ChainFeed } from './chain-feed';
import { buildRows, contractsFrom, LIVE_CAP, NEAR_SPAN } from './chain-model';
import { centeredRange } from '../../../lib/option-window';
import type { ChainContract } from '../../../lib/option-expiry';

const NOW = Date.parse('2026-12-24T10:31:00+08:00');
const rows = buildRows(janContracts() as ChainContract[]);
const ATM = rows.findIndex(r => r.strike === 37400);
const future = { code: 'TXFR1', target_code: 'TXFA7', security_type: 'FUT', exchange: 'TAIFEX' } as unknown as ContractInfo;
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const clock = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');

const snap = (code: string, over: Partial<Snapshot> = {}) => ({ code, datetime: clock(), close: 100, buy_price: 99, buy_volume: 3, sell_price: 101, sell_volume: 4, total_volume: 12, change_price: 1, ...over }) as Snapshot;
const answer = (list: ContractBase[]) => list.map(c => snap(c.target_code || c.code, c.code === 'IX0001' ? { close: 37412.5 } : c.code === 'TXFR1' ? { close: 37430 } : {}));
const book = (code: string, bid: string, ask: string, over: Record<string, unknown> = {}) => {
    const [date, time] = clock().split(' ') as [string, string];
    m.quotes.set(code, { bidask: { code, date, time, bid_price: [bid], bid_volume: [Number(bid) > 0 ? 5 : 0], ask_price: [ask], ask_volume: [Number(ask) > 0 ? 5 : 0], ...over } });
    m.quoteListeners.get(code)?.forEach(l => l());
};
const setStatus = (status: string) => {
    m.status = status;
    noteAllFeedsBroken();
    for (const q of m.quotes.values()) if (q.bidask) markOldFrame(q.bidask as never);
    m.statusListeners.forEach(l => l());
};

let feed: ChainFeed;
const wantAt = (center: number) => feed.setWant({
    probe: rows[0]!.call!, underlying: 'IX0001',
    live: contractsFrom(rows, { first: center - 6, last: center + 5 }, center),
    near: contractsFrom(rows, centeredRange(center, rows.length, NEAR_SPAN), center),
});
const start = (center = ATM) => { feed.setFuture(future); wantAt(center); feed.setActive(true); };
const code = (offset: number, side: 'call' | 'put' = 'call') => rows[ATM + offset]![side]!.code;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('BroadcastChannel', undefined);
    m.status = 'live';
    m.quotes.clear();
    m.registry.clear();
    m.broker.clear();
    m.calls.length = m.traffic.length = 0;
    m.peak = m.unsubscribed = 0;
    m.fails = m.hang = false;
    m.quota = 'left';
    m.snapshots.mockReset().mockImplementation(async (list: ContractBase[]) => answer(list));
    feed = createChainFeed();
});
afterEach(async () => {
    m.fails = m.hang = false;
    // 沒有結果的請求會擋住 quote-ownership 的佇列，不留給下一個測試
    m.hung.splice(0).forEach(end => end());
    feed.stop();
    await run(20_000);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('訂閱的數量與速度', () => {
    it('只訂五檔、最多 24 筆、離價平近的先訂、每筆至少隔 200 毫秒', async () => {
        expect(LIVE_CAP * 2).toBe(24);
        start();
        await run(12_000);
        expect(m.broker.size).toBe(MAX_SUBS);
        expect(new Set(m.calls.map(c => c.type))).toEqual(new Set(['BidAsk']));
        expect(m.calls.slice(0, 2).map(c => c.code).sort()).toEqual([code(0), code(0, 'put')].sort());
        const gaps = m.calls.slice(1).map((c, i) => c.at - m.calls[i]!.at);
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(SUB_GAP_MS);
        expect(m.calls).toHaveLength(MAX_SUBS);
    });

    it('整個範圍換掉時，券商那邊同時也不超過 24 筆；換完是新的 24 筆', async () => {
        start();
        await run(12_000);
        wantAt(ATM - 20);
        await run(20_000);
        // 訂閱和退訂合計，任何 5 秒內不超過 40 次
        expect(Math.max(...m.traffic.map(t => m.traffic.filter(x => x >= t && x < t + 5_000).length))).toBeLessThanOrEqual(40);
        expect(m.peak).toBeLessThanOrEqual(MAX_SUBS);
        expect([...m.broker].sort()).toEqual(contractsFrom(rows, { first: ATM - 26, last: ATM - 15 }, ATM - 20).map(c => c.code).sort());
    });

    it('一直換範圍也不超過 24 筆', async () => {
        start();
        for (const d of [3, 9, 15, -6, -14, 0, 20]) { await run(1_700); wantAt(ATM + d); }
        await run(20_000);
        expect(m.peak).toBeLessThanOrEqual(MAX_SUBS);
        expect(m.broker.size).toBe(MAX_SUBS);
    });

    it('退到背景、離開都全部放掉；馬上回來時不會同時超過', async () => {
        start();
        await run(12_000);
        feed.setActive(false);
        await run(4_000);
        expect(m.broker.size).toBe(0);
        feed.setActive(true);
        await run(12_000);
        expect(m.broker.size).toBe(MAX_SUBS);
        feed.stop();
        feed.setFuture(future);
        wantAt(ATM + 20);
        feed.setActive(true);
        await run(15_000);
        expect(m.peak).toBeLessThanOrEqual(MAX_SUBS);
    });

    it('不在交易時段不訂閱；最後交易日 13:30 後放掉並說明', async () => {
        vi.setSystemTime(Date.parse('2026-12-24T14:10:00+08:00'));
        start();
        await run(6_000);
        expect(m.calls).toHaveLength(0);
        expect(feed.getStatus().session).toBe('closed');
        feed.stop();
        vi.setSystemTime(Date.parse('2027-01-20T13:29:30+08:00'));
        start();
        await run(15_000);
        expect(m.broker.size).toBe(MAX_SUBS);
        await run(30_000);
        expect(m.broker.size).toBe(0);
        expect(feed.getStatus().session).toBe('ended');
    });

    it('夜盤照樣訂閱', async () => {
        vi.setSystemTime(Date.parse('2026-12-25T02:00:00+08:00'));
        start();
        await run(12_000);
        expect(m.broker.size).toBe(MAX_SUBS);
        expect(feed.getStatus().session).toBe('night');
        expect(feed.getReference()).toMatchObject({ label: '台指期近月', value: 37430 });
    });
});

describe('訂閱失敗', () => {
    it('連續失敗 3 筆就停下來並說明；快照照樣顯示；重試只再試這些', async () => {
        m.fails = true;
        start();
        await run(12_000);
        expect(m.calls.length).toBe(3);
        expect(feed.getStatus().failed).toBe(MAX_SUBS);
        expect(feed.view(code(0))).toMatchObject({ quote: 'snapshot', bid: 99, ask: 101 });
        const before = m.calls.length;
        await run(60_000);
        expect(m.calls).toHaveLength(before);
        m.fails = false;
        feed.retry();
        await run(12_000);
        expect(m.broker.size).toBe(MAX_SUBS);
        expect(feed.getStatus().failed).toBe(0);
    });

    it('一直沒有結果的 10 秒後放下', async () => {
        m.hang = true;
        start();
        await run(9_000);
        expect(feed.getStatus().failed).toBe(0);
        await run(3_000);
        expect(feed.getStatus().failed).toBe(1);
    });

    it('斷線時全部改成快照並說明；重新連線後要收到新的才是即時', async () => {
        start();
        await run(12_000);
        book(code(0), '105', '106');
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 105, ask: 106 });
        setStatus('down');
        expect(feed.getStatus().streaming).toBe(false);
        expect(feed.view(code(0))).toMatchObject({ quote: 'snapshot', bid: 99 });
        setStatus('live');
        await run(1_000);
        expect(feed.view(code(0)).quote).toBe('snapshot');
        book(code(0), '107', '108');
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 107 });
    });
});
const REPAINT = 300;

describe('即時與快照', () => {
    it('沒有買價（0 或沒有量）、只有一邊、試撮', async () => {
        start();
        await run(12_000);
        book(code(0), '0', '0.1');
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: null, ask: 0.1 });
        book(code(0), '50', '60', { simtrade: true });
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'snapshot', bid: 99, ask: 101 });
    });

    it('沒有訂閱的列，store 裡就算有五檔也用快照', async () => {
        book(code(15), '1', '2');
        start();
        await run(12_000);
        expect(feed.view(code(15))).toMatchObject({ quote: 'snapshot', bid: 99, at: expect.any(Number) });
    });

    it('兩次快照都和手上同一份五檔不同（別的裝置退訂了）：不當即時、重送一次；收到新的就恢復', async () => {
        start();
        await run(10_500);
        for (const c of [code(0), code(1)]) book(c, '99', '101');
        book(code(0), '80', '82');
        await run(REPAINT);
        expect(feed.view(code(0)).quote).toBe('live');
        const calls = m.calls.length;
        await run(2 * SNAPSHOT_GAP_MS + 500);
        expect(feed.view(code(0))).toMatchObject({ quote: 'snapshot', bid: 99, ask: 101 });
        expect(feed.view(code(1)).quote).toBe('live');
        expect(m.calls.slice(calls).map(c => c.code)).toEqual([code(0)]);
        book(code(0), '98', '100');
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 98 });
    });

    it('一格最多每 250 毫秒通知一次，內容沒變不通知，別格不受影響', async () => {
        start();
        await run(12_000);
        const a = vi.fn(), b = vi.fn();
        feed.subscribe(code(0), a);
        feed.subscribe(code(1), b);
        for (let i = 0; i < 100; i++) { book(code(0), String(100 + i), String(102 + i)); await run(10); }
        await run(REPAINT);
        expect(a.mock.calls.length).toBeLessThanOrEqual(6);
        expect(feed.view(code(0)).bid).toBe(199);
        expect(b).not.toHaveBeenCalled();
    });
});

describe('快照', () => {
    it('一次合併查附近的履約價、加權與台指期，不超過 40 檔履約價；最快 10 秒一次', async () => {
        start();
        await run(0);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        const list = m.snapshots.mock.calls[0]![0] as ContractBase[];
        expect(list.slice(0, 2).map(c => c.code)).toEqual(['IX0001', 'TXFR1']);
        expect(list.length).toBeLessThanOrEqual(82);
        expect(feed.getReference()).toEqual({ label: '加權', value: 37412.5, time: '10:31:00' });
        // 換範圍、離開再回來都不會提早
        wantAt(ATM - 20);
        await run(3_000);
        feed.stop();
        wantAt(ATM);
        feed.setActive(true);
        await run(6_900);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        await run(200);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
        await run(30_000);
        expect(m.snapshots).toHaveBeenCalledTimes(5);
    });

    it('讀取失敗：說明、留著之前的價與時間、越隔越久；成功後恢復', async () => {
        start();
        await run(100);
        m.snapshots.mockRejectedValue(new Error('500'));
        await run(80_000);
        expect(m.snapshots.mock.calls.length).toBeLessThanOrEqual(5);
        expect(feed.getStatus().error).toContain('失敗');
        expect(feed.view(code(15))).toMatchObject({ quote: 'snapshot', bid: 99, at: NOW });
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list));
        await run(60_000);
        expect(feed.getStatus().error).toBeNull();
    });

    it('查詢流量用完：不再查，恢復後才查', async () => {
        m.snapshots.mockResolvedValue([]);
        m.quota = 'used';
        start();
        await run(60_000);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        expect(feed.getStatus().error).toContain('流量已用完');
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list));
        m.quotaReset!();
        await run(100);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
    });

    it('休市中只讀一次；盤中讀的，收盤後再讀一次就停', async () => {
        vi.setSystemTime(Date.parse('2026-12-26T12:00:00+08:00'));
        start();
        await run(120_000);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        feed.stop();
        await run(20 * 60_000);
        vi.setSystemTime(Date.parse('2026-12-28T13:44:30+08:00'));
        m.snapshots.mockClear();
        start();
        await run(180_000);
        const times = m.snapshots.mock.calls.length;
        expect(times).toBeLessThanOrEqual(5);
        expect(feed.view(code(0)).at).toBeGreaterThanOrEqual(Date.parse('2026-12-28T13:45:00+08:00'));
        await run(120_000);
        expect(m.snapshots).toHaveBeenCalledTimes(times);
    });

    it('伺服器沒有給的合約說沒有資料；離開 10 分鐘後回來不顯示之前的', async () => {
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list).filter(s => s.code !== code(1)));
        start();
        await run(100);
        expect(feed.view(code(1)).quote).toBe('missing');
        feed.stop();
        await run(11 * 60_000);
        m.snapshots.mockImplementation(() => new Promise(() => undefined));
        start();
        expect(feed.view(code(0)).quote).toBe('none');
        expect(feed.referenceTried()).toBe(false);
    });
});
