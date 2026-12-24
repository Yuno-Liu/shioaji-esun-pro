// 走勢買賣力的逐筆彙總（lib/line-flow.ts）：時間解析、每分鐘分桶（與走勢 K 棒同 label）、tick_type 分流、
// 金額門檻分類、累積線、歷史與即時接合（不重複、不漏）、快取與請求數、失敗重試、漏量重抓；設定（lib/line-indicators.ts）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SseTick } from '../../lib/types/market';
import { QUOTA_RECHECK_MS } from '../../lib/quote-quota';
import type { HistoryTicks } from '../../lib/types/tick';

const m = vi.hoisted(() => ({
    fetch: vi.fn(),
    used: false,
    listeners: new Set<(tk: unknown) => void>(),
}));
vi.mock('../../lib/shioaji', () => ({ fetchHistoryTicks: m.fetch }));
vi.mock('../../lib/api', () => ({ apiGet: async () => ({ connections: 1, bytes: m.used ? 100 : 1, limit_bytes: 100, remaining_bytes: m.used ? 0 : 99 }) }));
vi.mock('../../lib/stream', () => ({
    onAnyTick: (fn: (tk: unknown) => void) => { m.listeners.add(fn); return () => { m.listeners.delete(fn); }; },
}));

import { noteAllFeedsBroken, noteFeedReplayed, setQuoteFeed } from '../../lib/book-continuity';
import {
    addFlowTick,
    aggregateHistory,
    buyRatio,
    dateDigits,
    dateOfWallClock,
    dayStartUtc,
    FLOW_GAP_REFETCH_MIN_MS,
    FLOW_RETRY_MIN_MS,
    flowView,
    lineFlowRequestsForTest,
    lineFlowSupported,
    newFlowAgg,
    resetLineFlowForTest,
    retainLineFlow,
    retainVolumeProfile,
    takeAfterJoin,
    tickSecondsOfDay,
} from './line-flow';
import ticks2330 from './__fixtures__/ticks-2330-20261224.json';
import { defaultLineIndicatorSettings, LINE_FLOW_THRESHOLDS, sanitizeLineIndicatorSettings, thresholdIndex, thresholdLabel } from './line-indicators';

const DAY = dayStartUtc('20261105');
const at = (hms: string) => DAY + tickSecondsOfDay(hms);
const sod = (hms: string) => tickSecondsOfDay(hms);
const T500 = thresholdIndex(500);
const contract = { exchange: 'TSE', code: '2330', security_type: 'STK' } as never;

function hist(rows: Array<[string, number, number, number]>): HistoryTicks {
    return {
        datetime: rows.map(r => `2026-11-05 ${r[0]}`),
        close: rows.map(r => r[1]),
        volume: rows.map(r => r[2]),
        tick_type: rows.map(r => r[3]),
        bid_price: [], bid_volume: [], ask_price: [], ask_volume: [],
    };
}
function live(time: string, close: number, volume: number, tickType: number, total: number, extra: Partial<SseTick> = {}): SseTick {
    return { code: '2330', date: '2026/11/05', time, open: '0', high: '0', low: '0', close: String(close), volume, total_volume: total, tick_type: tickType, ...extra };
}
const emit = (tk: SseTick) => { for (const fn of [...m.listeners]) fn(tk); };
const flush = () => new Promise(r => setTimeout(r, 0));

describe('line-flow 純函式', () => {
    it('時間解析：日期與時間之間可為空白或 T，微秒保留；日期取 8 位數字', () => {
        expect(tickSecondsOfDay('2026-11-05 09:01:02.123456')).toBeCloseTo(9 * 3600 + 62.123456, 6);
        expect(tickSecondsOfDay('2026-11-05T13:30:00')).toBe(13.5 * 3600);
        expect(tickSecondsOfDay('09:00:00.5')).toBe(9 * 3600 + 0.5);
        expect(tickSecondsOfDay('bad')).toBeNaN();
        expect(dateDigits('2026/11/05')).toBe('20261105');
        expect(dateDigits('2026-11-05 09:00:00')).toBe('20261105');
        expect(dateOfWallClock(at('09:30:00'))).toBe('2026-11-05');
    });

    it('每分鐘分桶與走勢 K 棒同 label：時間無條件進位到分；開盤前、13:25 起（收盤集合競價、盤後）不計', () => {
        const agg = newFlowAgg();
        agg.openingSeen = true; // 這個測試只看分桶（開盤集合競價另測）
        const add = (hms: string) => addFlowTick(agg, DAY, sod(hms), 100, 1, 1);
        expect(add('08:59:59.9')).toBe(false); // 開盤前
        expect(add('09:00:00')).toBe(false); // 時段起點本身不屬於這個時段
        expect(add('09:00:00.2')).toBe(true); // → 09:01
        expect(add('09:01:00')).toBe(true); // 09:01
        expect(add('09:01:00.1')).toBe(true); // 09:02
        expect(add('13:24:59.9')).toBe(true); // 連續交易最後 → 13:25
        expect(add('13:25:00')).toBe(false); // 收盤集合競價時段
        expect(add('13:30:00')).toBe(false); // 收盤集合競價的撮合
        expect(add('14:30:00')).toBe(false); // 盤後定價
        const labels = [...agg.minutes.keys()].sort((a, b) => a - b).map(t => new Date(t * 1000).toISOString().slice(11, 16));
        expect(labels).toEqual(['09:01', '09:02', '13:25']);
        expect(agg.minutes.get(at('09:01:00'))!.buy).toBe(2);
    });

    it('集合競價不計：當日第一筆在 09:00:30 前（開盤集合競價，不論 tick_type）略過；之後才開始的第一筆照常計', () => {
        // 真實資料（2330，2026-11-06）：開盤那筆 09:00:04.75 9,656 張（標內盤）、收盤 13:30:00 5,833 張（標外盤）
        const a = newFlowAgg();
        expect(addFlowTick(a, DAY, sod('09:00:04.752354'), 2020, 9656, 2)).toBe(false);
        expect(a.openingSeen).toBe(true);
        expect(addFlowTick(a, DAY, sod('09:00:04.797877'), 2020, 1, 2)).toBe(true);
        expect(addFlowTick(a, DAY, sod('13:30:00'), 2135, 5833, 1)).toBe(false);
        const m = a.minutes.get(at('09:01:00'))!;
        expect([m.buy, m.sell, a.ticks]).toEqual([0, 1, 1]);
        // 第一筆的 tick_type 為 0 也算開盤（判斷只做一次）
        const z = newFlowAgg();
        expect(addFlowTick(z, DAY, sod('09:00:03'), 50, 100, 0)).toBe(false);
        expect(addFlowTick(z, DAY, sod('09:00:05'), 50, 2, 1)).toBe(true);
        // 冷門股：開盤沒有撮合，第一筆在 09:00:30 之後是連續交易，照常計
        const late = newFlowAgg();
        expect(addFlowTick(late, DAY, sod('09:12:00'), 30, 5, 1)).toBe(true);
        expect(late.openingSeen).toBe(true);
    });

    it('tick_type 分流：1 外盤、2 內盤；0 或其他、量 ≤ 0、價格 ≤ 0 不計', () => {
        const agg = newFlowAgg();
        agg.openingSeen = true;
        addFlowTick(agg, DAY, sod('09:00:10'), 100, 3, 1);
        addFlowTick(agg, DAY, sod('09:00:20'), 100, 2, 2);
        expect(addFlowTick(agg, DAY, sod('09:00:30'), 100, 9, 0)).toBe(false);
        expect(addFlowTick(agg, DAY, sod('09:00:40'), 100, 9, 3)).toBe(false);
        expect(addFlowTick(agg, DAY, sod('09:00:50'), 100, 0, 1)).toBe(false);
        expect(addFlowTick(agg, DAY, sod('09:00:50'), 0, 5, 1)).toBe(false);
        const mm = agg.minutes.get(at('09:01:00'))!;
        expect([mm.buy, mm.sell, agg.ticks]).toEqual([3, 2, 2]);
    });

    it('大單以單筆成交金額（價格 × 張 × 1000）≥ 門檻分類，每個門檻各記一份', () => {
        expect(LINE_FLOW_THRESHOLDS).toEqual([100, 300, 500, 1000, 2000]);
        const agg = newFlowAgg();
        agg.openingSeen = true;
        addFlowTick(agg, DAY, sod('09:00:10'), 1000, 5, 1); // 500 萬：≥100、300、500
        addFlowTick(agg, DAY, sod('09:00:20'), 1000, 4, 2); // 400 萬：≥100、300
        addFlowTick(agg, DAY, sod('09:00:30'), 1000, 1, 1); // 100 萬：≥100
        addFlowTick(agg, DAY, sod('09:00:40'), 99.5, 1, 2); // 9.95 萬：小單
        const mm = agg.minutes.get(at('09:01:00'))!;
        expect(mm.bigBuy).toEqual([6, 5, 5, 0, 0]);
        expect(mm.bigSell).toEqual([4, 4, 0, 0, 0]);
        expect([mm.buy, mm.sell]).toEqual([6, 5]);
    });

    it('flowView：時間由舊到新；每分鐘外內盤、累積淨買、大單／小單累積淨買；外盤比', () => {
        const agg = newFlowAgg();
        addFlowTick(agg, DAY, sod('09:02:00'), 1000, 10, 2); // 09:02 大單賣 10
        addFlowTick(agg, DAY, sod('09:00:30'), 1000, 6, 1); // 09:01 大單買 6
        addFlowTick(agg, DAY, sod('09:00:40'), 100, 2, 2); // 09:01 小單賣 2
        addFlowTick(agg, DAY, sod('09:01:30'), 100, 3, 1); // 09:02 小單買 3
        const v = flowView(agg, T500);
        expect(v.times).toEqual([at('09:01:00'), at('09:02:00')]);
        expect(v.buy).toEqual([6, 3]);
        expect(v.sell).toEqual([2, 10]);
        expect(v.cumNet).toEqual([4, -3]);
        expect(v.bigNet).toEqual([6, -4]);
        expect(v.smallNet).toEqual([-2, 1]);
        expect([v.totalBuy, v.totalSell]).toEqual([9, 12]);
        expect(v.index.get(at('09:02:00'))).toBe(1);
        // 門檻 1 千萬：只有 09:02 那筆 1 千萬的賣單算大單；2 千萬：全部算小單
        expect(flowView(agg, thresholdIndex(1000)).bigNet).toEqual([0, -10]);
        expect(flowView(agg, thresholdIndex(2000)).bigNet).toEqual([0, 0]);
        expect(buyRatio(9, 12)).toBeCloseTo(42.857, 2);
        expect(buyRatio(0, 0)).toBeNull();
    });

    it('歷史接合：最後一筆歷史之前的緩衝略過；同一時間的略過與歷史相同的筆數，其餘接上', () => {
        const { agg, join } = aggregateHistory(hist([
            ['09:05:00.400000', 100, 1, 1],
            ['09:05:00.500000', 100, 1, 1],
            ['09:05:00.500000', 100, 2, 2],
        ]), DAY);
        expect(agg.ticks).toBe(3);
        expect(join).toEqual({ lastSod: sod('09:05:00.5'), sameCount: 2 });
        const taken = ['09:05:00.4', '09:05:00.5', '09:05:00.5', '09:05:00.5', '09:05:01'].map(h => takeAfterJoin(join, sod(h)));
        expect(taken).toEqual([false, false, false, true, true]);
        // 沒有歷史：全部接上
        const empty = aggregateHistory(hist([]), DAY).join;
        expect(takeAfterJoin(empty, sod('09:00:01'))).toBe(true);
    });

    it('只提供股票＋ETF', () => {
        expect(lineFlowSupported({ security_type: 'STK', code: '2330' })).toBe(true);
        expect(lineFlowSupported({ security_type: 'STK', code: '0050' })).toBe(true);
        // SDK 1.7 以前權證可能標成 STK：以代號編碼區間判斷（lib isWarrantContract，上游 #394）
        expect(lineFlowSupported({ security_type: 'STK', code: '030392' })).toBe(false);
        for (const t of ['WRT', 'IND', 'FUT', 'OPT', undefined, null]) expect(lineFlowSupported({ security_type: t, code: '2330' })).toBe(false);
        expect(lineFlowSupported(null)).toBe(false);
    });
});

describe('line-indicators 設定', () => {
    it('預設兩個都關閉、門檻 500 萬；損毀或不認得的門檻回預設', () => {
        expect(defaultLineIndicatorSettings()).toEqual({ version: 1, flow: false, bigSmall: false, threshold: 500 });
        expect(sanitizeLineIndicatorSettings({ version: 1, flow: true, bigSmall: 'yes', threshold: 700 })).toEqual({ version: 1, flow: true, bigSmall: false, threshold: 500 });
        expect(sanitizeLineIndicatorSettings({ version: 2, flow: true })).toEqual(defaultLineIndicatorSettings());
        expect(sanitizeLineIndicatorSettings(null)).toEqual(defaultLineIndicatorSettings());
        expect([100, 500, 1000, 2000].map(thresholdLabel)).toEqual(['100萬', '500萬', '1千萬', '2千萬']);
    });
});

describe('line-flow 快取與即時累加', () => {
    let now = Date.UTC(2026, 10, 5, 2, 0, 0);
    beforeEach(() => {
        resetLineFlowForTest();
        m.fetch.mockReset();
        m.listeners.clear();
        now = Date.UTC(2026, 10, 5, 2, 0, 0);
        vi.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        resetLineFlowForTest();
    });

    it('請求進行中的即時成交先緩衝，只接在最後一筆歷史之後（不重複、不漏）；之後的成交直接累加', async () => {
        let resolve!: (h: HistoryTicks) => void;
        m.fetch.mockReturnValueOnce(new Promise<HistoryTicks>(r => { resolve = r; }));
        const onChange = vi.fn();
        const h = retainLineFlow(contract, '2026-11-05', onChange);
        expect(m.fetch).toHaveBeenCalledWith(contract, '2026-11-05');
        expect(h.get().status).toBe('loading');
        // 請求期間：一筆已在歷史裡（同時間），一筆在歷史之後
        emit(live('09:01:10.000000', 100, 5, 1, 15));
        emit(live('09:01:20.000000', 100, 7, 2, 22));
        resolve(hist([['09:00:30.000000', 100, 10, 1], ['09:01:10.000000', 100, 5, 1]]));
        await flush();
        const v1 = flowView(h.get().agg, T500);
        expect(h.get().status).toBe('ready');
        expect([v1.totalBuy, v1.totalSell]).toEqual([15, 7]);
        // 之後的成交直接累加；零股、試撮、別的日期、別的代碼不計
        emit(live('09:02:00.000000', 100, 3, 1, 25));
        emit(live('09:02:01.000000', 100, 9, 1, 25, { intraday_odd: true }));
        emit(live('09:02:02.000000', 100, 9, 1, 25, { simtrade: true }));
        emit({ ...live('09:02:03.000000', 100, 9, 1, 34), date: '2026/11/06' });
        emit({ ...live('09:02:03.000000', 100, 9, 1, 34), code: '2317' });
        const v2 = flowView(h.get().agg, T500);
        expect([v2.totalBuy, v2.totalSell]).toEqual([18, 7]);
        expect(onChange).toHaveBeenCalled();
        h.release();
    });

    it('同檔同日：再次取用（換週期、換檔再回來）沿用快取，只送 1 次請求', async () => {
        m.fetch.mockResolvedValue(hist([['09:00:30', 100, 1, 1]]));
        const a = retainLineFlow(contract, '2026-11-05', () => undefined);
        await flush();
        a.release();
        now += 10 * 60_000;
        const b = retainLineFlow(contract, '2026-11-05', () => undefined);
        expect(b.get().status).toBe('ready');
        expect(lineFlowRequestsForTest('2330', '2026-11-05')).toBe(1);
        // 另一個日期是另一份
        retainLineFlow(contract, '2026-11-04', () => undefined);
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('失敗不自動重試；重新取用且距失敗 ≥ FLOW_RETRY_MIN_MS 才重抓', async () => {
        m.fetch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(hist([]));
        const a = retainLineFlow(contract, '2026-11-05', () => undefined);
        await flush();
        expect(a.get().status).toBe('error');
        a.release();
        now += FLOW_RETRY_MIN_MS - 1;
        const b = retainLineFlow(contract, '2026-11-05', () => undefined);
        expect(m.fetch).toHaveBeenCalledTimes(1);
        b.release();
        now += 1;
        const c = retainLineFlow(contract, '2026-11-05', () => undefined);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        await flush();
        expect(c.get().status).toBe('ready');
    });

    it('累計量顯示中間漏了成交：有人在看且距上次下載 ≥ FLOW_GAP_REFETCH_MIN_MS 才重抓；重抓期間保留目前的彙總', async () => {
        m.fetch.mockResolvedValue(hist([['09:00:30', 100, 10, 1]]));
        const h = retainLineFlow(contract, '2026-11-05', () => undefined);
        await flush();
        emit(live('09:01:10', 100, 1, 1, 11));
        emit(live('09:01:20', 100, 1, 1, 12)); // 連續
        expect(m.fetch).toHaveBeenCalledTimes(1);
        emit(live('09:01:30', 100, 1, 1, 50)); // 漏了 37 張，但距上次下載不到 2 分鐘
        expect(m.fetch).toHaveBeenCalledTimes(1);
        now += FLOW_GAP_REFETCH_MIN_MS;
        emit(live('09:03:00', 100, 1, 1, 80)); // 又漏了 → 重抓
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(h.get().status).toBe('ready');
        h.release();
    });

    it('每日查詢流量用完（#650）：回空當成失敗並附說明；有人在看時恢復後重抓一次，沒人看不查', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
        const recheck = async () => { now += QUOTA_RECHECK_MS; await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 600); };
        try {
            now += 86_400_000; // 流量的答案會共用一段時間
            m.used = true;
            m.fetch.mockResolvedValueOnce(hist([])).mockResolvedValueOnce(hist([])).mockResolvedValue(hist([['09:00:30', 100, 10, 1]]));
            const h = retainLineFlow(contract, '2026-11-05', () => undefined);
            await vi.advanceTimersByTimeAsync(1);
            expect(h.get().status).toBe('error');
            expect(h.get().quota).toMatch(/流量已用完.*08:00 恢復/);
            h.release();
            m.used = false;
            await recheck();
            expect(m.fetch).toHaveBeenCalledTimes(1);
            m.used = true;
            now += 120_000;
            const again = retainLineFlow(contract, '2026-11-05', () => undefined);
            await vi.advanceTimersByTimeAsync(1);
            await recheck();
            expect(m.fetch).toHaveBeenCalledTimes(2); // 還沒恢復
            m.used = false;
            await recheck();
            expect(m.fetch).toHaveBeenCalledTimes(3);
            expect(again.get()).toMatchObject({ status: 'ready', quota: null });
            again.release();
        } finally {
            m.used = false;
            vi.useRealTimers();
        }
    });
});

// 真實資料：2330，2026-12-24（同價同內外盤的連續成交合併成一筆；開盤、收盤、盤後定價三筆原樣），全天 13,537 張
const real = (): HistoryTicks => ({
    datetime: ticks2330.rows.map(r => `${ticks2330.date}T${r[0]}`),
    close: ticks2330.rows.map(r => Number(r[1])),
    volume: ticks2330.rows.map(r => Number(r[2])),
    tick_type: ticks2330.rows.map(r => Number(r[3])),
    bid_price: [], bid_volume: [], ask_price: [], ask_volume: [],
});

describe('分價（VolumeProfile）', () => {
    it('真實資料：每個價位加起來等於當日總量 13,537 張；開盤、收盤集合競價與盤後定價只算進總量', () => {
        const { profile, agg } = aggregateHistory(real(), dayStartUtc('20261224'));
        expect(profile.total).toBe(13_537);
        expect([...profile.prices.values()].reduce((a, p) => a + p.total, 0)).toBe(13_537);
        expect(profile.prices.size).toBe(10);
        // 不分內外＝開盤 1,125＋收盤 1,664＋盤後定價 25
        expect(profile.total - profile.outer - profile.inner).toBe(1125 + 1664 + 25);
        expect(profile.prices.get(2120)).toEqual({ price: 2120, total: 3990, outer: 1404, inner: 897 });
        expect(profile.prices.get(2100)!.total).toBe(1954);
        expect(profile.lastSod).toBe(14.5 * 3600);
        expect(profile.lastPrice).toBe(2120);
        // 內外盤和走勢副圖同一個判斷
        const v = flowView(agg, T500);
        expect([v.totalBuy, v.totalSell]).toEqual([profile.outer, profile.inner]);
    });

    it('tick_type 0 只算總量；量或價格不是正數、認不得時間、日期不是那一天的不計', () => {
        const h = hist([['09:00:05', 100, 5, 1], ['09:10:00', 100, 2, 0], ['09:11:00', 100, 0, 1], ['09:12:00', 0, 3, 1], ['bad', 100, 7, 1], ['09:13:00', 101, 4, 2]]);
        h.datetime.push('2026-11-04 13:30:00');
        h.close.push(99);
        h.volume.push(50);
        h.tick_type.push(1);
        const { profile } = aggregateHistory(h, DAY);
        expect(profile).toMatchObject({ total: 11, outer: 0, inner: 4, amount: 100 * 7 + 101 * 4, lastPrice: 101 });
        expect([...profile.prices.keys()]).toEqual([100, 101]);
    });
});

const feed = (state: 'opening' | 'open' | 'closed', code = '2330') => setQuoteFeed({ code } as never, 'Tick', false, state);

describe('分價與走勢副圖共用一次下載', () => {
    beforeEach(() => feed('open'));
    let now = Date.UTC(2026, 10, 5, 2, 0, 0);
    beforeEach(() => {
        resetLineFlowForTest();
        m.fetch.mockReset().mockResolvedValue(hist([['09:00:05', 100, 10, 1], ['09:01:00', 100, 5, 1]]));
        m.listeners.clear();
        now = Date.UTC(2026, 10, 5, 2, 0, 0);
        vi.spyOn(Date, 'now').mockImplementation(() => now);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        resetLineFlowForTest();
    });

    it.each(['副圖先開', '分價先開'])('%s：只送一次請求，兩邊都有資料；全部關掉再開也不再送', async first => {
        const open = [() => retainLineFlow(contract, '2026-11-05', () => undefined), () => retainVolumeProfile(contract, '2026-11-05', () => undefined)];
        if (first === '分價先開') open.reverse();
        const a = open[0]!();
        const b = open[1]!();
        await flush();
        expect(a.get().status).toBe('ready');
        expect(b.get().status).toBe('ready');
        a.release();
        b.release();
        now += 600_000;
        for (const fn of open) fn().release();
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('即時成交接在歷史之後，不重複；收盤集合競價只通知分價，副圖不重畫也不改變', async () => {
        const onFlow = vi.fn();
        const onProfile = vi.fn();
        const flow = retainLineFlow(contract, '2026-11-05', onFlow);
        const profile = retainVolumeProfile(contract, '2026-11-05', onProfile);
        emit(live('09:01:00', 100, 5, 1, 15)); // 已在歷史裡
        emit(live('09:01:10', 101, 3, 2, 18));
        await flush();
        expect(profile.get().profile).toMatchObject({ total: 18, outer: 5, inner: 3 });
        expect(profile.get()).toMatchObject({ liveTotal: 18, busy: false });
        onFlow.mockClear();
        onProfile.mockClear();
        emit(live('13:30:00', 102, 40, 1, 58));
        emit(live('13:30:00', 102, 9, 1, 58, { simtrade: true }));
        emit(live('13:30:00', 102, 9, 1, 58, { intraday_odd: true }));
        expect(onProfile).toHaveBeenCalledTimes(1);
        expect(onFlow).not.toHaveBeenCalled();
        expect(profile.get().profile).toMatchObject({ total: 58, outer: 5, inner: 3, lastPrice: 102 });
        expect(profile.get().liveTotal).toBe(58);
        expect(flowView(flow.get().agg, T500)).toMatchObject({ totalBuy: 5, totalSell: 3 });
        emit(live('13:24:00', 101, 1, 1, 58));
        expect(onFlow).toHaveBeenCalledTimes(1);
    });

    it('重新讀取：剛讀過回傳還要等多久，不送；時間到才送，期間保留資料；失敗標出來', async () => {
        const h = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        expect(h.reload()).toBe(0); // 正在讀，不另外送
        await flush();
        now += 10_000;
        expect(h.reload()).toBe(FLOW_RETRY_MIN_MS - 10_000);
        expect(m.fetch).toHaveBeenCalledTimes(1);
        now += FLOW_RETRY_MIN_MS;
        m.fetch.mockRejectedValueOnce(new Error('timeout'));
        expect(h.reload()).toBe(0);
        expect(h.get()).toMatchObject({ status: 'ready', busy: true, profile: { total: 15 } });
        await flush();
        expect(h.get()).toMatchObject({ status: 'ready', busy: false, reloadFailed: true, profile: { total: 15 } });
        now += FLOW_RETRY_MIN_MS;
        h.reload();
        await flush();
        expect(h.get().reloadFailed).toBe(false);
        expect(m.fetch).toHaveBeenCalledTimes(3);
    });

    it('離開期間訂閱中斷過：分價再開時重抓一次；副圖自己再開照舊不重抓；當日結束後才下載的不再重抓', async () => {
        const day = '2026-11-05';
        const h = retainVolumeProfile(contract, day, () => undefined);
        await flush();
        expect(h.get()).toMatchObject({ complete: true, dayDone: false });
        h.release();
        feed('closed');
        now = Date.UTC(2026, 10, 5, 12, 0, 0); // 台北 20:00
        feed('open');
        retainLineFlow(contract, day, () => undefined).release();
        expect(m.fetch).toHaveBeenCalledTimes(1);
        const again = retainVolumeProfile(contract, day, () => undefined);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(again.get().complete).toBe(false); // 換上新的之前，手上的不算完整
        await flush();
        expect(again.get()).toMatchObject({ complete: true, dayDone: true });
        again.release();
        feed('closed');
        now += 600_000;
        retainVolumeProfile(contract, day, () => undefined).release();
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('收盤後重抓，下載期間訂閱才接回來：下載到的就是全部，之後兩邊再開都不再重抓', async () => {
        const day = '2026-11-05';
        const first = retainVolumeProfile(contract, day, () => undefined);
        await flush();
        first.release();
        feed('closed');
        now = Date.UTC(2026, 10, 5, 12, 0, 0); // 台北 20:00
        const again = retainVolumeProfile(contract, day, () => undefined);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        feed('open');
        await flush();
        expect(again.get()).toMatchObject({ complete: true, dayDone: true, busy: false });
        again.release();
        now += FLOW_GAP_REFETCH_MIN_MS + 1_000;
        retainLineFlow(contract, day, () => undefined).release();
        retainVolumeProfile(contract, day, () => undefined).release();
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('盤中下載期間訂閱中斷又接回來：下載完不算完整，之後再開會重抓一次', async () => {
        const h = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        feed('closed');
        feed('open');
        await flush();
        expect(h.get()).toMatchObject({ complete: false, dayDone: false });
        expect(m.fetch).toHaveBeenCalledTimes(1);
        h.release();
        now += FLOW_GAP_REFETCH_MIN_MS;
        const again = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        await flush();
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(again.get().complete).toBe(true);
        again.release();
    });

    it('開著時斷線：還沒重新訂閱成功前不算接回來也不重抓；接回來時距上次下載夠久才重抓一次，別檔的訂閱變動不觸發', async () => {
        const h = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        await flush();
        now += FLOW_GAP_REFETCH_MIN_MS;
        noteAllFeedsBroken();
        expect(h.get()).toMatchObject({ complete: false, feed: null });
        expect(m.fetch).toHaveBeenCalledTimes(1);
        m.fetch.mockRejectedValue(new Error('timeout'));
        noteFeedReplayed({ code: '2330', quote_type: 'Tick' });
        expect(m.fetch).toHaveBeenCalledTimes(2);
        await flush();
        expect(h.get()).toMatchObject({ complete: false, reloadFailed: true });
        now += FLOW_GAP_REFETCH_MIN_MS;
        feed('open', '2317');
        expect(m.fetch).toHaveBeenCalledTimes(2);
        h.release();
    });

    it('中斷後下一筆成交的累計量等於加總：證實沒有漏，不用重抓', async () => {
        const h = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        await flush();
        emit(live('09:59:00', 100, 1, 1, 16));
        feed('closed');
        feed('open');
        expect(h.get()).toMatchObject({ liveTotal: 16, liveSure: false, complete: false });
        emit(live('10:00:30', 100, 2, 1, 18));
        expect(h.get()).toMatchObject({ liveTotal: 18, liveSure: true, complete: true, profile: { total: 18 } });
        h.release();
        now += FLOW_GAP_REFETCH_MIN_MS;
        retainVolumeProfile(contract, '2026-11-05', () => undefined).release();
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('總量對不上：距上次下載夠久才馬上重抓，否則下次開啟時', async () => {
        const h = retainVolumeProfile(contract, '2026-11-05', () => undefined);
        await flush();
        h.missing();
        expect(m.fetch).toHaveBeenCalledTimes(1);
        now += FLOW_GAP_REFETCH_MIN_MS;
        h.missing();
        expect(m.fetch).toHaveBeenCalledTimes(2);
    });
});

describe('lineFlowSupported：美股', () => {
    it('region US 不提供（逐筆來源只查台股）', () => {
        expect(lineFlowSupported({ security_type: 'STK', code: 'AAPL', region: 'US' })).toBe(false);
        expect(lineFlowSupported({ security_type: 'STK', code: '2330', region: 'TW' })).toBe(true);
    });
});
