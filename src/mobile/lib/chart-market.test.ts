// 圖表市場轉接層（美股唯讀看盤第 2 期）：台股照原本的函式；美股的查詢區間（紐約日期）、K 棒標籤（09:30:00 歸 09:31、
// 收盤競價歸 16:00、夏令／冬令）、逐筆成交（零股只加量、一般盤圖不收盤前盤後）、盤前盤後歷史退路、走勢基準線。
// 時間一律以 Date.UTC 建立（CI 是 UTC、本機是台北），美東時間明確換算：11 月是 EST（UTC−5）、7 月是 EDT（UTC−4）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyCumulativeVolume } from '../../lib/chart-live-bars';
import { recordUsTick, resetUsQuotesForTest, noteUsReference, type UsTickMeta } from '../../lib/us/us-quotes';
import { splitDateRange } from '../../lib/us/us-history';
import { aggregate } from '../../lib/utils/kbars';
import { chartQueryRange } from './chart-ranges';
import { chartMarketFor, nyDateOffset, resetCumulativeVolume, US_CHART_DAYS, usChartQueryRange, usExtendedFor, usLineReference, type ChartTradeEvent } from './chart-market';

const m = vi.hoisted(() => ({ tickListeners: new Set<(tk: unknown) => void>(), usResets: new Set<() => void>(), epoch: 1 }));
vi.mock('../../lib/stream', () => ({
    onAnyTick: (fn: (tk: unknown) => void) => { m.tickListeners.add(fn); return () => { m.tickListeners.delete(fn); }; },
    onUsTickStreamReset: (fn: () => void) => { m.usResets.add(fn); return () => { m.usResets.delete(fn); }; },
    streamConnectionEpoch: () => m.epoch,
}));

/** 牆鐘當 UTC 編碼的秒數（圖表時間軸） */
const wall = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
const US = { security_type: 'STK', region: 'US' } as const;
const TW = { security_type: 'STK' } as const;

function meta(over: Partial<UsTickMeta> & { ts: number }): UsTickMeta {
    return { key: 'US:AAPL', price: '100', session: 'Regular', volume: 10, totalVolume: 1000, ...over };
}

beforeEach(() => {
    resetUsQuotesForTest();
    m.tickListeners.clear();
    m.usResets.clear();
    m.epoch = 1;
});
afterEach(() => {
    resetUsQuotesForTest();
});

describe('台股：原本的函式（行為不變）', () => {
    it('時段種類、查詢區間、K 棒標籤、可下單與原本相同', () => {
        const mk = chartMarketFor(TW);
        expect(mk.us).toBe(false);
        expect(mk.kind).toBe('STK');
        for (const p of ['line', '1m', '5m', '15m', '60m', '1D'] as const) expect(mk.queryRange(p)).toEqual(chartQueryRange(p, 'STK'));
        const t = wall(2026, 11, 5, 9, 36, 0);
        // 09:36:00 的成交屬於 09:37 那一分（[m, m+60) → m+60）
        expect([1, 5, 60, 1440].map(n => mk.barTime(t, n))).toEqual([wall(2026, 11, 5, 9, 37), wall(2026, 11, 5, 9, 40), wall(2026, 11, 5, 10, 0), wall(2026, 11, 5, 0, 0)]);
        expect(mk.extendedOnly(t)).toBe(false);
        expect(mk.tradable).toBe(true);
        expect(chartMarketFor({ security_type: 'IND' }).tradable).toBe(false);
        expect(chartMarketFor({ security_type: 'FUT', combo: true } as never).tradable).toBe(false);
        // usExtended 對台股無效
        expect(chartMarketFor(TW, { usExtended: true }).usExtended).toBe(false);
    });

    it('即時成交：onAnyTick 只取這一檔、排除盤中零股，欄位同原本', () => {
        const got: ChartTradeEvent[] = [];
        const off = chartMarketFor(TW).subscribeTrades('2330', tr => got.push(tr));
        for (const fn of m.tickListeners) {
            fn({ code: '2330', date: '2026-11-05', time: '10:00:00', close: '1080', volume: 2, total_volume: 900, simtrade: false, avg_price: '1077.5' });
            fn({ code: '2330', intraday_odd: true, date: '2026-11-05', time: '10:00:01', close: '1081', volume: 1, total_volume: 1 });
            fn({ code: '2317', date: '2026-11-05', time: '10:00:02', close: '200', volume: 1, total_volume: 1 });
            fn({ code: '2330', date: '2026-11-05', time: '08:59:00', close: '1090', volume: 0, total_volume: 'x', simtrade: true });
        }
        expect(got).toEqual([
            { price: 1080, time: wall(2026, 11, 5, 10, 0), volume: 2, own: 2, total: 900, sim: false, avg: 1077.5 },
            { price: 1090, time: wall(2026, 11, 5, 8, 59), volume: 0, own: 0, total: null, sim: true, avg: undefined },
        ]);
        off();
        expect(m.tickListeners.size).toBe(0);
    });
});

describe('N 分 K 分桶：歷史與即時同一個函式', () => {
    const FUT = { security_type: 'FUT', underlying_kind: 'I' } as const;
    /** 一整天每分鐘的成交，逐分鐘比對：即時落的那一根＝把那一分的歷史 K 棒聚合後的那一根 */
    function assertSame(mk: ReturnType<typeof chartMarketFor>, from: number, to: number, minutes: readonly number[], labelOf = (t: number) => Math.floor(t / 60) * 60 + 60) {
        for (const n of minutes) {
            for (let t = from + 30; t < to; t += 60) {
                const bar = { time: labelOf(t), open: 1, high: 1, low: 1, close: 1, volume: 1 };
                const [agg] = aggregate([bar], n, 0, label => mk.labelTime(label, n));
                expect(mk.barTime(t, n)).toBe(agg!.time);
            }
        }
    }

    it('整點對齊與從開盤起算都一致（含跨午夜的夜盤、不整除的分鐘數、日 K）', () => {
        const d = wall(2026, 11, 5, 0, 0);
        for (const anchor of ['clock', 'session'] as const) {
            assertSame(chartMarketFor(TW, { anchor }), d + 9 * 3600, d + 13.5 * 3600, [1, 3, 7, 45, 240, 1440]);
            assertSame(chartMarketFor(FUT, { anchor }), d + 8.75 * 3600, d + 29 * 3600, [1, 7, 45, 60, 240, 1440]);
            assertSame(chartMarketFor(US, { anchor }), d + 9.5 * 3600, d + 16 * 3600, [1, 7, 60, 240, 1440]);
        }
    });

    it('從開盤起算：股票 09:00、期貨日盤 08:45／夜盤 15:00；預設整點', () => {
        const at = (h: number, mi: number) => wall(2026, 11, 5, h, mi);
        const stk = chartMarketFor(TW, { anchor: 'session' });
        expect(stk.barTime(at(9, 10), 45)).toBe(at(9, 45));
        expect(stk.barTime(at(13, 29), 60)).toBe(at(13, 30)); // 最後一根截到收盤
        const fut = chartMarketFor(FUT, { anchor: 'session' });
        expect(fut.barTime(at(8, 45), 60)).toBe(at(9, 45));
        expect(fut.barTime(at(15, 0), 45)).toBe(at(15, 45));
        const clock = chartMarketFor(FUT);
        expect(clock.anchorKind).toBeNull();
        expect(clock.barTime(at(8, 45), 60)).toBe(at(9, 0));
    });

    it('日盤較長的期貨（黃金等）照自己的時段從開盤起算', () => {
        expect(chartMarketFor({ security_type: 'FUT', underlying_kind: 'C' }, { anchor: 'session' }).anchorKind).toBe('FUT_LONG');
        expect(chartMarketFor({ security_type: 'FUT', root: 'CDF', underlying_kind: 'S' }, { anchor: 'session' }).anchorKind).toBe('FUT_LATE');
    });
});

describe('台股：即時量取累計量的差（#555）', () => {
    let code = '';
    const run = (cum = emptyCumulativeVolume()) => {
        const got: ChartTradeEvent[] = [];
        chartMarketFor(TW, { targetCode: () => code }).subscribeTrades('2330', tr => got.push(tr), cum);
        const send = (time: string, volume: number, total: number, date = '2026-11-05') => {
            const before = got.length;
            for (const fn of m.tickListeners) fn({ code: '2330', date, time, close: '1080', volume, total_volume: total });
            return got.length > before ? got.at(-1)!.volume : null;
        };
        return { got, cum, send };
    };
    beforeEach(() => { code = ''; });

    it('第一筆用自己的量；中間漏收以累計差補回（own 仍是自己的量）；重複送的是 0；亂序晚到的不送', () => {
        const { got, send } = run();
        expect(send('10:00:00', 2, 90_000)).toBe(2);
        expect(send('10:00:05', 3, 90_010)).toBe(10);
        expect(got.at(-1)).toMatchObject({ volume: 10, own: 3, total: 90_010 });
        expect(send('10:00:05', 3, 90_010)).toBe(0);
        expect(send('10:00:03', 1, 90_006)).toBeNull();
        expect(send('10:00:06', 1, 90_011)).toBe(1);
    });

    it('重新連線、換日、換實際合約、載入歷史後重設：下一筆只算自己的量', () => {
        const { cum, send } = run();
        send('10:00:00', 2, 1000);
        m.epoch = 2;
        expect(send('10:00:05', 3, 5000)).toBe(3);
        code = 'TXFL6';
        expect(send('10:00:06', 4, 9000)).toBe(4);
        expect(send('10:00:07', 5, 12_000, '2026-11-06')).toBe(5);
        resetCumulativeVolume(cum);
        expect(send('10:00:08', 6, 20_000, '2026-11-06')).toBe(6);
        expect(send('10:00:09', 1, 20_004, '2026-11-06')).toBe(4);
    });
});

describe('美股：查詢區間（紐約日期，1 分 K 天數）', () => {
    // 2026-11-27 10:00 美東（EST）＝ 15:00Z
    const now = Date.UTC(2026, 10, 27, 15, 0, 0);

    it('走勢 5、1 分 5（今天−4，與台股走勢、桌面美股 1 分 K 相同）、5 分 7、15 分 14、60 分 30（1 個請求）、日 90（3 段）', () => {
        expect(US_CHART_DAYS).toEqual([[1, 5], [5, 7], [15, 14], [30, 21], [60, 30], [240, 60], [1440, 90]]);
        // 自訂分鐘取不小於 N 的那一級，最多 60 天（2 段）
        expect(usChartQueryRange('3m', now)).toEqual(usChartQueryRange('5m', now));
        const h240 = usChartQueryRange('240m', now);
        expect(h240).toEqual({ start: '2026-09-29', end: '2026-11-27' });
        expect(splitDateRange(h240.start, h240.end)).toHaveLength(2);
        expect(usChartQueryRange('line', now)).toEqual({ start: '2026-11-23', end: '2026-11-27' });
        expect(usChartQueryRange('1m', now)).toEqual({ start: '2026-11-23', end: '2026-11-27' });
        expect(splitDateRange('2026-11-23', '2026-11-27')).toHaveLength(1);
        expect(usChartQueryRange('5m', now)).toEqual({ start: '2026-11-21', end: '2026-11-27' });
        expect(usChartQueryRange('15m', now)).toEqual({ start: '2026-11-14', end: '2026-11-27' });
        const h60 = usChartQueryRange('60m', now);
        expect(h60).toEqual({ start: '2026-10-29', end: '2026-11-27' });
        expect(splitDateRange(h60.start, h60.end)).toHaveLength(1);
        const d = usChartQueryRange('1D', now);
        expect(d).toEqual({ start: '2026-08-30', end: '2026-11-27' });
        expect(splitDateRange(d.start, d.end)).toHaveLength(3);
    });

    it('用紐約日期，不是 UTC 或台北日期：11-28 03:00Z＝美東 11-27 22:00', () => {
        const late = Date.UTC(2026, 10, 28, 3, 0, 0);
        expect(nyDateOffset(0, late)).toBe('2026-11-27');
        expect(usChartQueryRange('1m', late).end).toBe('2026-11-27');
    });

    it('週一休市後週二開盤前，走勢與 1 分 K 的區間含上週五', () => {
        // 2026-09-07（一）勞動節休市；09-08（二）08:00 美東（EDT，UTC−4）＝ 12:00Z
        const tue = Date.UTC(2026, 8, 8, 12, 0, 0);
        expect(usChartQueryRange('line', tue)).toEqual({ start: '2026-09-04', end: '2026-09-08' });
        expect(usChartQueryRange('1m', tue)).toEqual({ start: '2026-09-04', end: '2026-09-08' });
        // 2026-12-25（五）聖誕節休市；12-28（一）05:00 美東（EST）＝ 10:00Z：區間含 12-24（四）
        const mon = Date.UTC(2026, 11, 28, 10, 0, 0);
        expect(usChartQueryRange('line', mon)).toEqual({ start: '2026-12-24', end: '2026-12-28' });
    });

    it('日 K 固定一般盤', () => {
        expect(usExtendedFor('1D', true)).toBe(false);
        expect(usExtendedFor('5m', true)).toBe(true);
        expect(usExtendedFor('line', false)).toBe(false);
    });
});

describe('美股：K 棒標籤', () => {
    it('09:30:00 歸 09:31、收盤競價 16:00:01 歸 16:00、5 分 K 與日 K', () => {
        const mk = chartMarketFor(US);
        expect(mk.us).toBe(true);
        expect(mk.kind).toBe('US');
        expect(mk.tradable).toBe(false);
        expect(mk.barTime(wall(2026, 11, 24, 9, 30, 0), 1)).toBe(wall(2026, 11, 24, 9, 31));
        expect(mk.barTime(wall(2026, 11, 24, 9, 30, 0.4), 1)).toBe(wall(2026, 11, 24, 9, 31));
        expect(mk.barTime(wall(2026, 11, 24, 16, 0, 1), 1)).toBe(wall(2026, 11, 24, 16, 0));
        expect(mk.barTime(wall(2026, 11, 24, 9, 30, 0), 5)).toBe(wall(2026, 11, 24, 9, 35));
        expect(mk.barTime(wall(2026, 11, 24, 15, 59, 30), 1440)).toBe(wall(2026, 11, 24, 0, 0));
        // 走勢分桶夾在時段內
        const win = { start: wall(2026, 11, 24, 9, 30), end: wall(2026, 11, 24, 16, 0), night: false };
        expect(mk.lineBucket(win, wall(2026, 11, 24, 9, 30, 0))).toBe(wall(2026, 11, 24, 9, 31));
        expect(mk.lineBucket(win, wall(2026, 11, 24, 16, 0, 1))).toBe(wall(2026, 11, 24, 16, 0));
    });

    it('全時段：盤前 04:00:00 歸 04:01；盤前盤後的標籤是 extendedOnly（斷層不補抓）', () => {
        const mk = chartMarketFor(US, { usExtended: true });
        expect(mk.kind).toBe('US_ALL');
        // 夜盤 21:00 開盤成交歸 21:01，屬延長時段
        expect(mk.barTime(wall(2026, 12, 8, 21, 0, 0), 1)).toBe(wall(2026, 12, 8, 21, 1));
        expect(mk.extendedOnly(wall(2026, 12, 8, 21, 1))).toBe(true);
        expect(mk.barTime(wall(2026, 11, 24, 4, 0, 0), 1)).toBe(wall(2026, 11, 24, 4, 1));
        expect(mk.extendedOnly(wall(2026, 11, 24, 8, 0))).toBe(true);
        expect(mk.extendedOnly(wall(2026, 11, 24, 10, 0))).toBe(false);
        expect(chartMarketFor(US).extendedOnly(wall(2026, 11, 24, 8, 0))).toBe(false);
    });
});

describe('美股：逐筆成交（subscribeUsSessionTicks＋usChartTrade）', () => {
    const collect = (extended = false) => {
        const got: ChartTradeEvent[] = [];
        const off = chartMarketFor(US, { usExtended: extended }).subscribeTrades('US:AAPL', tr => got.push(tr));
        return { got, off };
    };

    it('冬令（EST）：09:30:00 開盤成交歸 09:31；收盤競價（AfterHours 16:00:01）歸 16:00；不走 onAnyTick', () => {
        const mk = chartMarketFor(US);
        const { got, off } = collect();
        expect(m.tickListeners.size).toBe(0);
        // 09:30:00 EST ＝ 14:30:00Z
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 14, 30, 0), price: '100.5', volume: 300, totalVolume: 300 }));
        // 16:00:01 EST ＝ 21:00:01Z，SDK 把收盤競價標 AfterHours
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 21, 0, 1), session: 'AfterHours', price: '101', volume: 5000, totalVolume: 9000 }));
        // 16:05 盤後成交：一般盤圖不收
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 21, 5, 0), session: 'AfterHours', price: '102', volume: 10 }));
        expect(got).toHaveLength(2);
        expect(got[0]).toMatchObject({ price: 100.5, volume: 300, total: 300, sim: false });
        expect(got[0]!.volumeOnly).toBeUndefined();
        expect(mk.barTime(got[0]!.time, 1)).toBe(wall(2026, 11, 24, 9, 31));
        expect(mk.barTime(got[1]!.time, 1)).toBe(wall(2026, 11, 24, 16, 0));
        off();
    });

    it('夏令（EDT）：09:30:00 EDT ＝ 13:30:00Z 一樣歸 09:31', () => {
        const mk = chartMarketFor(US);
        const { got, off } = collect();
        recordUsTick(meta({ ts: Date.UTC(2026, 6, 15, 13, 30, 0) }));
        expect(got).toHaveLength(1);
        expect(mk.barTime(got[0]!.time, 1)).toBe(wall(2026, 7, 15, 9, 31));
        off();
    });

    it('零股（一般盤 updatesLast=false、oddLot）只加量（volumeOnly）', () => {
        const { got, off } = collect();
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 15, 0, 0), price: '120', volume: 3, updatesLast: false, oddLot: true }));
        expect(got).toHaveLength(1);
        expect(got[0]).toMatchObject({ price: 120, volume: 3, volumeOnly: true });
        off();
    });

    it('盤前成交：一般盤圖不收、含盤前盤後才收；其他商品不通知', () => {
        const regular = collect();
        const ext = collect(true);
        // 08:00 EST ＝ 13:00Z
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 13, 0, 0), session: 'PreMarket', price: '99' }));
        recordUsTick(meta({ key: 'US:MSFT', ts: Date.UTC(2026, 10, 24, 15, 0, 0) }));
        expect(regular.got).toHaveLength(0);
        expect(ext.got).toHaveLength(1);
        expect(ext.got[0]!.price).toBe(99);
        regular.off();
        ext.off();
    });
});

describe('美股：即時量取累計量的差（#555）', () => {
    // 10:00:00 EST ＝ 15:00:00Z
    const at = (s: number, over: Partial<UsTickMeta> = {}) => recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 15, 0, s), ...over }));
    const run = (extended = false) => {
        const got: number[] = [];
        const off = chartMarketFor(US, { usExtended: extended }).subscribeTrades('US:AAPL', tr => got.push(tr.volume));
        return { got, off };
    };

    it('沒送來的零股、特殊條件成交由累計差補回；串流重連後重新記基準；取消訂閱兩個都退掉', () => {
        const { got, off } = run();
        at(0, { volume: 100, totalVolume: 50_000 });
        at(5, { volume: 100, totalVolume: 50_900 });
        at(6, { volume: 5, totalVolume: 50_900, updatesLast: false, oddLot: true }); // 重複送的零股：沒有量可加，不送
        expect(got).toEqual([100, 900]);
        for (const fn of m.usResets) fn();
        at(8, { volume: 10, totalVolume: 60_000 });
        expect(got).toEqual([100, 900, 10]);
        off();
        expect(m.usResets.size).toBe(0);
        at(9, { volume: 10, totalVolume: 60_010 });
        expect(got).toHaveLength(3);
    });

    it('換盤別重新記基準：盤前累計不算進一般盤第一根；收盤競價（AfterHours 16:00:01）仍算一般盤', () => {
        const { got, off } = run(true);
        // 09:29:59 EST 盤前、09:30:01 一般盤
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 14, 29, 59), session: 'PreMarket', volume: 10, totalVolume: 1000 }));
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 14, 30, 1), volume: 20, totalVolume: 80_000 }));
        // 15:59:58 一般盤、16:00:01 收盤競價
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 20, 59, 58), volume: 30, totalVolume: 900_000 }));
        recordUsTick(meta({ ts: Date.UTC(2026, 10, 24, 21, 0, 1), session: 'AfterHours', volume: 5000, totalVolume: 905_100 }));
        expect(got).toEqual([10, 20, 30, 5100]);
        off();
    });
});

describe('美股：基準線', () => {
    it('走勢基準線：該交易日已知的參考價，其次是適用的合約檔參考價；都沒有回 null', () => {
        const contract = { us_reference: '190', reference_date: '2026-11-23' };
        expect(usLineReference('US:AAPL', contract, '2026-11-24')).toBe(190);
        // 合約檔參考價的收盤日不是前一個平日：不適用
        expect(usLineReference('US:AAPL', contract, '2026-11-25')).toBeNull();
        noteUsReference('US:AAPL', '2026-11-25', 191.5);
        expect(usLineReference('US:AAPL', contract, '2026-11-25')).toBe(191.5);
        expect(usLineReference('US:AAPL', {}, '2026-11-24')).toBeNull();
    });
});
