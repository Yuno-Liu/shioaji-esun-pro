// 自選美股列的迷你走勢（lib/watch-sparkline-data.ts，region 'US'）與每日查詢流量用完（#650）。網路層 apiPost／apiGet 以替身取代：
// - 一般盤時段：夏令 13:30–20:00 UTC、冬令 14:30–21:00 UTC；盤前、夜盤、週末取最近一個交易日；休市日往前補找。
// - 前收取前一個交易日最後一根的收盤；尾段只接一般盤成交。
// - 只有 retain（可見列）才查、同時最多 2 個、同一個交易日不重複查。
// - 流量用完：不記成沒有資料、不蓋掉已有的走勢，恢復後重查一次；查不到流量也不記成沒有資料。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ apiPost: vi.fn(), fetchKbars: vi.fn(), quota: 'left' as 'left' | 'used' | 'unknown' }));
vi.mock('../../lib/shioaji', () => ({ fetchKbars: m.fetchKbars }));
vi.mock('../../lib/api', () => ({
    apiPost: m.apiPost,
    apiGet: async () => {
        if (m.quota === 'unknown') throw new Error('offline');
        return { connections: 1, bytes: m.quota === 'used' ? 100 : 1, limit_bytes: 100, remaining_bytes: m.quota === 'used' ? 0 : 99 };
    },
}));

import { QUOTA_RECHECK_MS } from '../../lib/quote-quota';
import { resetUsHistoryForTest } from '../../lib/us/us-history';
import { wallClockToUtc } from '../../lib/utils/kbars';
import {
    getSparklinePoints,
    getSparklineXs,
    recordSparkTick,
    resetSparklinesForTest,
    retainSparkline,
    SPARK_CONCURRENCY,
    SPARK_RETRY_MS,
    sparklineQueueForTest,
    sparkSessionClosed,
} from './watch-sparkline-data';

const us = (code = 'AAPL') => ({ region: 'US', security_type: 'STK', exchange: 'NASDAQ', code, target_code: null }) as unknown as ContractBase;
const tw = { security_type: 'STK', exchange: 'TSE', code: '2330', target_code: null } as unknown as ContractBase;
const KEY = 'US:AAPL';
type Row = [utcMs: number, close: number];
const answer = (rows: Row[]) => {
    const c = rows.map(r => r[1]);
    return { datetime: rows.map(r => new Date(r[0]).toISOString().slice(0, 19)), Open: c, High: c, Low: c, Close: c, Volume: c.map(() => 1), Amount: c.map(() => 0) };
};
/** 伺服器照日期（美東）回傳；資料是 UTC 的 K 棒結束時間 */
const serve = (rows: Row[]) => m.apiPost.mockImplementation(async (_path: string, body: { start: string; end: string }) =>
    answer(rows.filter(([ms]) => {
        const day = new Date(ms).toISOString().slice(0, 10);
        return m.quota !== 'used' && day >= body.start && day <= body.end;
    })));
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const ranges = () => m.apiPost.mock.calls.map(c => [(c[1] as { start: string }).start, (c[1] as { end: string }).end]);
const points = () => getSparklinePoints(KEY, 'US');

beforeEach(() => {
    resetSparklinesForTest();
    resetUsHistoryForTest();
    m.apiPost.mockReset();
    m.fetchKbars.mockReset();
    m.quota = 'left';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
    resetSparklinesForTest();
    vi.useRealTimers();
});

describe('美股一般盤時段', () => {
    it.each([
        // 週三 11:00 美東；開盤是 UTC 13:30（夏令）／14:30（冬令）
        ['夏令', Date.UTC(2026, 6, 15, 15), Date.UTC(2026, 6, 15, 13, 30), Date.UTC(2026, 6, 14, 20), ['2026-07-14', '2026-07-15']],
        ['冬令', Date.UTC(2026, 11, 16, 16), Date.UTC(2026, 11, 16, 14, 30), Date.UTC(2026, 11, 15, 21), ['2026-12-15', '2026-12-16']],
    ])('%s：開盤、收盤落在橫軸兩端，前一天的收盤是前收', async (_name, now, open, prevClose, range) => {
        vi.setSystemTime(now);
        serve([[prevClose - 60_000, 98], [prevClose, 99], [open + 60_000, 100], [open + 195 * 60_000, 101], [open + 390 * 60_000, 102]]);
        const release = retainSparkline(us());
        await flush();
        expect(ranges()).toEqual([range]);
        expect(m.apiPost.mock.calls[0]![0]).toBe('/api/v1/data/kbars');
        expect(m.fetchKbars).not.toHaveBeenCalled();
        expect(points()).toEqual([100, 101, 102]);
        const xs = getSparklineXs(KEY, 'US')!;
        expect(xs[0]).toBeCloseTo(1 / 390, 10);
        expect(xs[1]).toBeCloseTo(0.5, 10);
        expect(xs[2]).toBe(1);
        release();
    });

    it('換夏令時間的週末前後：各用當天的時差', () => {
        // 2026-03-06（週五）收盤 21:00 UTC；2026-03-09（週一）收盤 20:00 UTC（寬限 4 分鐘）
        for (const [at, closed] of [
            [Date.UTC(2026, 2, 6, 20, 59), false], [Date.UTC(2026, 2, 6, 21, 5), true],
            [Date.UTC(2026, 2, 9, 19, 59), false], [Date.UTC(2026, 2, 9, 20, 5), true],
        ] as const) {
            vi.setSystemTime(at);
            expect(sparkSessionClosed('US'), new Date(at).toISOString()).toBe(closed);
        }
    });

    it.each([
        ['週三盤前', Date.UTC(2026, 11, 16, 14, 0), '2026-12-15'],
        ['週三凌晨夜盤', Date.UTC(2026, 11, 16, 6, 0), '2026-12-15'],
        ['週三收盤後', Date.UTC(2026, 11, 16, 23, 0), '2026-12-16'],
        ['週六', Date.UTC(2026, 11, 19, 15, 0), '2026-12-18'],
        ['週日', Date.UTC(2026, 11, 20, 15, 0), '2026-12-18'],
        ['週一盤前', Date.UTC(2026, 11, 21, 14, 0), '2026-12-18'],
    ])('%s：畫最近一個交易日', async (_name, now, day) => {
        vi.setSystemTime(now);
        const open = Date.parse(`${day}T14:30:00Z`);
        serve([[open + 60_000, 10], [open + 120_000, 11]]);
        retainSparkline(us())();
        await flush();
        expect(ranges()[0]![1]).toBe(day);
        expect(points()).toEqual([10, 11]);
        expect(m.apiPost).toHaveBeenCalledTimes(1);
    });

    it('休市日盤中：往前補找、畫前一個交易日，之後不重查；當天有成交才再讀當天的', async () => {
        // 2026-12-25（週五，耶誕節）美東 11:00
        vi.setSystemTime(Date.UTC(2026, 11, 25, 16));
        const prev = Date.UTC(2026, 11, 24, 14, 30);
        const rows: Row[] = [[Date.UTC(2026, 11, 23, 21), 9], [prev + 60_000, 10], [prev + 120_000, 11]];
        serve(rows);
        const release = retainSparkline(us());
        await flush();
        expect(ranges()).toEqual([['2026-12-24', '2026-12-25'], ['2026-12-20', '2026-12-25']]);
        expect(points()).toEqual([10, 11]);
        vi.advanceTimersByTime(3 * SPARK_RETRY_MS);
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        // 其實有開盤（冷門股第一筆成交）
        const now = Date.now();
        rows.push([now - 120_000, 12], [now - 60_000, 13]);
        const t = wallClockToUtc('2026-12-25T11:45:30');
        recordSparkTick(KEY, 'US', 13, t);
        recordSparkTick(KEY, 'US', 13, t + 1);
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(3);
        // 第一筆成交時就清掉前一天的線；K 棒之後的那一筆也接上
        expect(points()).toEqual([12, 13, 13]);
        release();
    });
});

describe('美股請求數', () => {
    it('沒有 retain（列不可見）不查；同時最多 2 個，離開畫面的排隊取消；同一個交易日再可見不重查', async () => {
        vi.setSystemTime(Date.UTC(2026, 11, 16, 23)); // 已收盤
        const open = Date.UTC(2026, 11, 16, 14, 30);
        serve([[open + 60_000, 10], [open + 120_000, 11]]);
        await flush();
        expect(m.apiPost).not.toHaveBeenCalled();
        const releases = ['AAPL', 'MSFT', 'NVDA'].map(c => retainSparkline(us(c)));
        expect(sparklineQueueForTest()).toEqual({ queued: 1, inflight: SPARK_CONCURRENCY });
        releases[2]!();
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        releases[0]!();
        vi.advanceTimersByTime(60 * 60_000);
        retainSparkline(us('AAPL'))();
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        // 台股同代碼是另一份
        expect(getSparklinePoints('AAPL')).toBeNull();
        releases[1]!();
    });
});

describe('每日查詢流量用完（#650）', () => {
    // 流量的答案會共用一段時間：各測試的時間依序往後
    const now = Date.UTC(2027, 0, 13, 23);
    const open = Date.UTC(2027, 0, 13, 14, 30);
    const rows: Row[] = [[open + 60_000, 10], [open + 120_000, 11]];

    it('空結果不記成沒有資料、不往前補找；可見的列恢復後重查一次，之後不再查', async () => {
        vi.setSystemTime(now);
        serve(rows);
        m.quota = 'used';
        const release = retainSparkline(us());
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(1);
        expect(points()).toBeNull();
        // 還沒恢復：不重查資料
        await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 1);
        expect(m.apiPost).toHaveBeenCalledTimes(1);
        m.quota = 'left';
        await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 1);
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        expect(points()).toEqual([10, 11]);
        await vi.advanceTimersByTimeAsync(3 * QUOTA_RECHECK_MS);
        expect(m.apiPost).toHaveBeenCalledTimes(2);
        release();
    });

    it('等恢復時離開畫面就取消；之後再可見才重查', async () => {
        vi.setSystemTime(now + 86_400_000);
        serve(rows.map(([ms, c]) => [ms + 86_400_000, c]));
        m.quota = 'used';
        const release = retainSparkline(us());
        await flush();
        release();
        m.quota = 'left';
        await vi.advanceTimersByTimeAsync(2 * QUOTA_RECHECK_MS);
        expect(m.apiPost).toHaveBeenCalledTimes(1);
        const again = retainSparkline(us());
        await flush();
        expect(points()).toEqual([10, 11]);
        again();
    });

    it('台股：收盤後補讀時流量用完，盤中讀到的走勢不被蓋掉，恢復後補讀', async () => {
        const kb = (r: [string, number][]) => ({ datetime: r.map(x => x[0]), Close: r.map(x => x[1]), Open: [], High: [], Low: [], Volume: [], Amount: [] });
        vi.setSystemTime(Date.UTC(2027, 0, 18, 2)); // 台北 10:00
        m.fetchKbars.mockResolvedValueOnce(kb([['2027-01-18 09:01:00', 100], ['2027-01-18 09:02:00', 101]])).mockResolvedValueOnce(kb([]));
        retainSparkline(tw)();
        await flush();
        expect(getSparklinePoints('2330')).toEqual([100, 101]);
        m.quota = 'used';
        vi.setSystemTime(Date.UTC(2027, 0, 18, 6)); // 台北 14:00
        const release = retainSparkline(tw);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints('2330')).toEqual([100, 101]);
        m.quota = 'left';
        m.fetchKbars.mockResolvedValueOnce(kb([['2027-01-18 09:01:00', 100], ['2027-01-18 13:30:00', 105]]));
        await vi.advanceTimersByTimeAsync(QUOTA_RECHECK_MS + 1);
        await flush();
        expect(getSparklinePoints('2330')).toEqual([100, 105]);
        release();
    });

    it('流量查不到：也不記成沒有資料，過了重試間隔再查', async () => {
        vi.setSystemTime(Date.UTC(2027, 0, 20, 23));
        m.quota = 'unknown';
        serve([]);
        const release = retainSparkline(us());
        await flush();
        expect(m.apiPost).toHaveBeenCalledTimes(1);
        m.quota = 'left';
        serve([[Date.UTC(2027, 0, 20, 14, 31), 10], [Date.UTC(2027, 0, 20, 14, 32), 11]]);
        await vi.advanceTimersByTimeAsync(SPARK_RETRY_MS + 1);
        await flush();
        expect(points()).toEqual([10, 11]);
        release();
    });
});
