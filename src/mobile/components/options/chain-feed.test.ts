// T 字報價的行情（以真的 lib/quote-ownership 與 lib/book-continuity，只替換 HTTP 與 SSE）：
// - 同時最多 24 筆、只訂五檔、一筆一筆隔開送；換範圍時前一批真的退訂後才補新的；離開、收盤全部放掉。
// - 訂閱失敗：停下來、說明、保留快照，不一直重送；重試與重新連線才再訂。
// - 快照：合併成一次、10 秒一次；畫面上有從來沒讀過的才提早，至少隔 1.5 秒、一次一個；失敗越隔越久；收盤後不再讀。
// - 即時的條件：斷線、試撮、別的裝置退訂、太久沒有確認過時不當即時；停住的一分鐘重送一次。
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
import { pinQuote } from '../../../lib/quote-ownership';
import { CLOCK_MS, createChainFeed, MAX_SUBS, REREAD_MS, RESEND_GAP_MS, SNAPSHOT_EARLY_GAP_MS, SNAPSHOT_GAP_MS, SUB_GAP_MS, type ChainFeed } from './chain-feed';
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
let unpin: (() => void)[] = [];
const wantAt = (center: number) => feed.setWant({
    probe: rows[0]!.call!, underlying: 'IX0001',
    live: contractsFrom(rows, { first: center - 6, last: center + 5 }, center),
    near: contractsFrom(rows, centeredRange(center, rows.length, NEAR_SPAN), center),
    screen: contractsFrom(rows, centeredRange(center, rows.length, 5), center),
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
    unpin.splice(0).forEach(end => end());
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

    it('條件單釘住的合約捲走後仍開著：不佔這一頁的名額，新的範圍全部訂得到', async () => {
        const pinned = [rows[ATM]!.call!, rows[ATM]!.put!, rows[ATM + 1]!.call!];
        unpin = pinned.map(c => pinQuote(c, 'BidAsk'));
        start();
        await run(12_000);
        wantAt(ATM - 20);
        await run(30_000);
        const wanted = contractsFrom(rows, { first: ATM - 26, last: ATM - 15 }, ATM - 20).map(c => c.code);
        expect([...m.broker].sort()).toEqual([...wanted, ...pinned.map(c => c.code)].sort());
    });

    it('退到背景時計時器停住、退訂還沒送出，換到別的範圍也不超過 24 筆', async () => {
        start();
        await run(12_000);
        feed.setActive(false);
        vi.setSystemTime(Date.now() + 5 * 60_000);
        wantAt(ATM + 20);
        feed.setActive(true);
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
        await run(5 * 60_000);
        const calls = m.calls.length;
        setStatus('live');
        // 重新連線會重訂一遍，這裡不另外重送
        await run(25_000);
        expect(m.calls).toHaveLength(calls);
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
        expect(m.calls.slice(calls).map(c => c.code).filter(c => c === code(0) || c === code(1))).toEqual([code(0)]);
        book(code(0), '98', '100');
        await run(REPAINT);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 98 });
    });

    it('快照讀不到、五檔也停住（別的裝置退訂了）：30 秒後不再當即時，並一筆一筆重送；收到新的就恢復', async () => {
        for (const end of ['error', 'quota'] as const) {
            start();
            await run(9_000);
            if (end === 'quota') { m.quota = 'used'; m.snapshots.mockResolvedValue([]); }
            else m.snapshots.mockRejectedValue(new Error('500'));
            book(code(0), '105', '106');
            await run(25_000);
            expect(feed.view(code(0)).quote).toBe('live');
            const calls = m.calls.length;
            await run(11_000);
            expect(feed.view(code(0))).toMatchObject({ quote: 'snapshot', bid: 99, ask: 101 });
            await run(10_000);
            const sent = m.calls.slice(calls);
            expect(sent.filter(c => c.code === code(0))).toHaveLength(1);
            expect(Math.min(...sent.slice(1).map((c, i) => c.at - sent[i]!.at))).toBeGreaterThanOrEqual(SUB_GAP_MS);
            // 同一個合約最快一分鐘一次
            await run(120_000);
            const times = m.calls.slice(calls).filter(c => c.code === code(0)).map(c => c.at);
            expect(times.length).toBeGreaterThanOrEqual(2);
            expect(Math.min(...times.slice(1).map((at, i) => at - times[i]!))).toBeGreaterThanOrEqual(RESEND_GAP_MS);
            book(code(0), '107', '108');
            await run(REPAINT);
            expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 107 });
            feed.stop();
            await run(20_000);
            feed = createChainFeed();
            m.snapshots.mockReset().mockImplementation(async (list: ContractBase[]) => answer(list));
        }
    });

    it('報價沒變、快照相同：一直是即時，不重送', async () => {
        start();
        await run(9_000);
        book(code(0), '99', '101');
        const before = m.calls.filter(c => c.code === code(0)).length;
        await run(120_000);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 99 });
        expect(m.calls.filter(c => c.code === code(0))).toHaveLength(before);
    });

    it('停住的合約：一分鐘內再停一次、重送失敗，之後都會再送，並說明有幾個停住', async () => {
        const resent = () => m.calls.filter(c => c.code === code(0)).length - 1;
        start();
        await run(9_000);
        book(code(0), '80', '82');
        await run(22_000);
        expect(resent()).toBe(1);
        // 恢復後馬上又停住：還不到一分鐘
        book(code(0), '81', '83');
        await run(25_000);
        expect(feed.view(code(0)).quote).toBe('snapshot');
        expect(resent()).toBe(1);
        expect(feed.getStatus()).toMatchObject({ stalled: 1, failed: 0 });
        m.fails = true;
        await run(40_000);
        expect(resent()).toBe(2);
        await run(35_000);
        expect(feed.getStatus().stalled).toBe(1);
        m.fails = false;
        await run(30_000);
        expect(resent()).toBe(3);
        book(code(0), '98', '100');
        await run(CLOCK_MS);
        expect(feed.view(code(0)).quote).toBe('live');
        expect(feed.getStatus().stalled).toBe(0);
    });

    it('退到背景時計時器停住、沒有真的退訂：回來後之前的五檔不當即時，收到新的才是', async () => {
        start();
        await run(12_000);
        book(code(0), '105', '106');
        await run(REPAINT);
        expect(feed.view(code(0)).quote).toBe('live');
        m.snapshots.mockImplementation(() => new Promise(() => undefined));
        for (const away of [5 * 60_000, 5_000]) {
            feed.setActive(false);
            vi.setSystemTime(Date.now() + away);
            feed.setActive(true);
            const seen = new Set<string>();
            for (let i = 0; i < 40; i++) { await run(200); seen.add(feed.view(code(0)).quote); }
            expect(m.calls.filter(c => c.code === code(0))).toHaveLength(1); // 真的沒有退訂過
            expect(seen.has('live')).toBe(false);
            book(code(0), '107', '108');
            await run(REPAINT);
            expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 107 });
        }
    });

    it('訂閱之前 store 裡已經有的五檔（別的畫面留下的）：快照確認過才當即時', async () => {
        unpin = [pinQuote(rows[ATM]!.call!, 'BidAsk')];
        await run(1_000);
        book(code(0), '99', '101');
        let reply = () => undefined as void;
        m.snapshots.mockImplementation((list: ContractBase[]) => new Promise(resolve => { reply = () => resolve(answer(list)); }));
        start();
        await run(6_000);
        expect(feed.view(code(0)).quote).toBe('none');
        reply();
        await run(100);
        expect(feed.view(code(0))).toMatchObject({ quote: 'live', bid: 99 });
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
    it('一次合併查附近的履約價、加權與台指期，不超過 40 檔履約價；畫面上都讀過的，10 秒一次', async () => {
        start();
        await run(0);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        const list = m.snapshots.mock.calls[0]![0] as ContractBase[];
        expect(list.slice(0, 2).map(c => c.code)).toEqual(['IX0001', 'TXFR1']);
        expect(list.length).toBeLessThanOrEqual(82);
        expect(feed.getReference()).toEqual({ label: '加權', value: 37412.5, time: '10:31:00' });
        // 換範圍（邊緣有沒讀過的，但不在畫面上）、離開再回來都不會提早
        wantAt(ATM - 10);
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

    describe('畫面上有從來沒讀過的', () => {
        /** 每次快照請求的時間 */
        let at: number[];
        beforeEach(() => {
            at = [];
            m.snapshots.mockImplementation(async (list: ContractBase[]) => { at.push(Date.now() - NOW); return answer(list); });
        });

        it('移到別的位置：1.5 秒後就讀，只多讀一次，之後照平常的間隔', async () => {
            start(ATM - 20);
            await run(200);
            wantAt(ATM + 15);
            expect(feed.view(code(15)).quote).toBe('none');
            await run(SNAPSHOT_EARLY_GAP_MS - 300);
            expect(at).toEqual([0]);
            await run(200);
            expect(at).toEqual([0, SNAPSHOT_EARLY_GAP_MS]);
            expect(feed.view(code(15))).toMatchObject({ quote: 'snapshot', bid: 99 });
            await run(SNAPSHOT_GAP_MS - 200);
            expect(at).toHaveLength(2);
            await run(200);
            expect(at).toEqual([0, SNAPSHOT_EARLY_GAP_MS, SNAPSHOT_EARLY_GAP_MS + SNAPSHOT_GAP_MS]);
            // 回到讀過的地方不提早
            wantAt(ATM - 20);
            await run(SNAPSHOT_GAP_MS - 200);
            expect(at).toHaveLength(3);
        });

        it('距上次已經超過 1.5 秒：馬上讀', async () => {
            start(ATM - 20);
            await run(4_000);
            wantAt(ATM + 15);
            await run(0);
            expect(at).toEqual([0, 4_000]);
        });

        it('前一次還沒回來：等它回來才讀，同時只有一個請求', async () => {
            let busy = 0, most = 0;
            m.snapshots.mockImplementation(async (list: ContractBase[]) => {
                at.push(Date.now() - NOW);
                most = Math.max(most, ++busy);
                await new Promise(resolve => setTimeout(resolve, 3_000));
                busy--;
                return answer(list);
            });
            start(ATM - 20);
            await run(100);
            wantAt(ATM + 15);
            await run(2_800);
            expect(at).toEqual([0]);
            await run(200);
            expect(at).toHaveLength(2);
            expect(at[1]).toBeGreaterThanOrEqual(3_000);
            await run(4_000);
            expect(most).toBe(1);
        });

        it('一直來回換位置：每次至少隔 1.5 秒，整條讀過之後就不再提早', async () => {
            start(ATM - 20);
            for (let i = 0; i < 60; i++) { await run(100); wantAt(ATM + [22, 0, -24][i % 3]!); }
            const gaps = at.slice(1).map((t, i) => t - at[i]!);
            expect(at.length).toBeGreaterThan(1);
            expect(Math.min(...gaps)).toBeGreaterThanOrEqual(SNAPSHOT_EARLY_GAP_MS);
            expect(at.length).toBeLessThanOrEqual(4);
        });

        it('伺服器沒有給、或畫面比會查的範圍大：不會一直提早', async () => {
            m.snapshots.mockImplementation(async (list: ContractBase[]) => { at.push(Date.now() - NOW); return answer(list).slice(0, 2); });
            feed.setFuture(future);
            feed.setWant({
                probe: rows[0]!.call!, underlying: 'IX0001', live: [],
                near: contractsFrom(rows, centeredRange(ATM, rows.length, NEAR_SPAN), ATM),
                screen: contractsFrom(rows, { first: 0, last: rows.length - 1 }, ATM),
            });
            feed.setActive(true);
            await run(SNAPSHOT_GAP_MS - 100);
            expect(at).toEqual([0]);
            expect(feed.view(code(0)).quote).toBe('missing');
        });

        it('讀取失敗、流量用完：不提早', async () => {
            m.snapshots.mockImplementation(async () => { at.push(Date.now() - NOW); throw new Error('500'); });
            start(ATM - 20);
            await run(100);
            wantAt(ATM + 15);
            await run(SNAPSHOT_GAP_MS - 200);
            expect(at).toEqual([0]);
            feed.stop();
            feed = createChainFeed();
            m.quota = 'used';
            m.snapshots.mockReset().mockResolvedValue([]);
            start(ATM - 20);
            await run(100);
            wantAt(ATM + 15);
            await run(60_000);
            expect(m.snapshots).toHaveBeenCalledTimes(1);
        });

        it('離開很久才回到原本的位置：馬上重讀；伺服器沒有給也只重讀一次', async () => {
            start(ATM - 20);
            await run(200);
            wantAt(ATM + 22);
            await run(REREAD_MS + 5_000);
            m.snapshots.mockImplementation(async (list: ContractBase[]) => { at.push(Date.now() - NOW); return answer(list).slice(0, 2); });
            const before = at.length;
            wantAt(ATM - 20);
            await run(SNAPSHOT_EARLY_GAP_MS);
            expect(at).toHaveLength(before + 1);
            await run(SNAPSHOT_GAP_MS - SNAPSHOT_EARLY_GAP_MS - 100);
            expect(at).toHaveLength(before + 1);
        });

        it('讀取失敗後離開再回來、換到期日：一樣不提早', async () => {
            m.snapshots.mockImplementation(async () => { at.push(Date.now() - NOW); throw new Error('500'); });
            start(ATM - 20);
            await run(100);
            feed.stop();
            wantAt(ATM + 15);
            feed.setActive(true);
            await run(SNAPSHOT_GAP_MS - 200);
            expect(at).toEqual([0]);
            await run(200);
            expect(at).toHaveLength(2);
        });

        it('休市中換位置：沒讀過的提早讀一次就停', async () => {
            vi.setSystemTime(Date.parse('2026-12-26T12:00:00+08:00'));
            start(ATM - 20);
            await run(100);
            wantAt(ATM + 15);
            await run(SNAPSHOT_EARLY_GAP_MS);
            expect(feed.view(code(15)).quote).toBe('snapshot');
            await run(120_000);
            expect(m.snapshots).toHaveBeenCalledTimes(2);
        });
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

    it('收盤後的回覆一直缺一個合約：也只再讀一次就停', async () => {
        vi.setSystemTime(Date.parse('2026-12-28T13:44:30+08:00'));
        start();
        await run(1_000);
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list).filter(s => s.code !== code(1)));
        await run(60_000);
        const times = m.snapshots.mock.calls.length;
        await run(180_000);
        expect(m.snapshots).toHaveBeenCalledTimes(times);
        // 之前讀到的留著，時間也是之前的
        expect(feed.view(code(1))).toMatchObject({ quote: 'snapshot', bid: 99 });
        expect(feed.view(code(1)).at).toBeLessThan(Date.parse('2026-12-28T13:45:00+08:00'));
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
