// 日 K 較早資料：分段後與「一次查完再聚合」完全相同（股票、期貨夜盤，伺服器依日曆日或交易日篩選都要對）；
// 空的一段、流量用完／剩不多／查不到、失敗、天數上限、同時只有一個請求、快取上限
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';
import type { Candle } from '../../lib/types/market';

const m = vi.hoisted(() => ({ post: vi.fn(), usage: vi.fn(), base: 'http://api' }));
vi.mock('../../lib/api', () => ({ apiGet: m.usage, apiPost: m.post }));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => m.base }));

import { isDaySessionLabel } from '../../lib/intraday-session';
import { aggregate, kbarsToCandles } from '../../lib/utils/kbars';
import { chartMarketFor } from './chart-market';
import {
    cachedOlder, joinDaily, loadOlderPart, MAX_OLDER_SYMBOLS, olderAtLimit, olderCacheSizeForTest, OlderStopError, resetOlderForTest, shiftDate, storeOlder, type OlderDaily,
} from './chart-daily-older';

const stock = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null } as unknown as ContractBase;
const futures = { exchange: 'TAIFEX', code: 'TXFR1', security_type: 'FUT', target_code: 'TXFL6' } as unknown as ContractBase;

interface Row { time: number; tradeDay: string; price: number }
const iso = (time: number) => new Date(time * 1000).toISOString();
const at = (date: string, minute: number) => Date.parse(`${date}T00:00:00Z`) / 1000 + minute * 60;
const weekend = (date: string) => [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

/** 假的 1 分 K（每 30 分一根就夠）；closed＝休市日 */
function rows(from: string, to: string, night: boolean, closed: readonly string[] = []): Row[] {
    const out: Row[] = [];
    let n = 0;
    let prev: string | null = null;
    for (let d = from; d <= to; d = shiftDate(d, 1)) {
        if (weekend(d) || closed.includes(d)) continue;
        const add = (time: number) => { n += 1; out.push({ time, tradeDay: d, price: 1000 + ((n * 37) % 101) }); };
        // 夜盤從前一個交易日 15:00 到隔天 05:00，算在這個交易日
        if (night && prev) for (let k = 1; k <= 28; k++) add(at(prev, 15 * 60 + k * 30));
        for (let k = 1; k <= 9; k++) add(at(d, (night ? 8 * 60 + 45 : 9 * 60) + k * 30));
        prev = d;
    }
    return out.sort((a, b) => a.time - b.time);
}
const kbars = (list: readonly Row[]) => ({
    datetime: list.map(r => iso(r.time).slice(0, 19).replace('T', ' ')),
    Open: list.map(r => r.price), High: list.map(r => r.price + 3), Low: list.map(r => r.price - 2), Close: list.map(r => r.price + 1), Volume: list.map(() => 7), Amount: list.map(() => 0),
});
type Filter = 'calendar' | 'trading';
const pick = (all: readonly Row[], start: string, end: string, by: Filter) => all.filter(r => {
    const day = by === 'trading' ? r.tradeDay : iso(r.time).slice(0, 10);
    return day >= start && day <= end;
});
const usage = (percent: number) => ({ connections: 1, bytes: percent, limit_bytes: 100, remaining_bytes: 100 - percent });
const labelOf = (c: ContractBase) => {
    const mk = chartMarketFor(c as Parameters<typeof chartMarketFor>[0]);
    return (t: number) => mk.labelTime(t, 1440);
};
const first = (base: string, seam: number): OlderDaily => ({ base, seam, from: base, bars: [], firstTime: seam, earliest: false });
const req = (c: ContractBase, from: OlderDaily, cancelled = () => false) => ({ contract: c, from, label: labelOf(c), cancelled });
const stopOf = async (p: Promise<unknown>) => {
    const e = await p.catch((x: unknown) => x);
    return e instanceof OlderStopError ? e.stop : e;
};

beforeEach(() => {
    resetOlderForTest();
    m.base = 'http://api';
    m.post.mockReset();
    m.usage.mockReset().mockResolvedValue(usage(10));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 24, 3)); // 台灣 2026-12-24 11:00
});
afterEach(() => { vi.useRealTimers(); });

describe('分段接起來與一次查完相同', () => {
    // 連假（跨兩段的交界）與週末
    const HOLIDAYS = ['2026-08-24', '2026-08-25', '2026-08-26', '2026-08-27', '2026-10-09', '2026-10-26'];
    it.each([
        ['股票', stock, false, 'calendar', '2026-08-26'],
        ['期貨，伺服器依日曆日篩選', futures, true, 'calendar', '2026-11-19'],
        ['期貨，伺服器依交易日篩選', futures, true, 'trading', '2026-11-19'],
        ['期貨，交界在週一（夜盤從週五開始）', futures, true, 'trading', '2026-11-23'],
        ['期貨，交界在休市日', futures, true, 'trading', '2026-10-26'],
    ] as const)('%s', async (_name, c, night, by, base) => {
        const all = rows('2025-01-02', '2026-12-24', night, HOLIDAYS);
        m.post.mockImplementation(async (_path: string, body: { start: string; end: string }) => kbars(pick(all, body.start, body.end, by)));
        const label = labelOf(c);
        const part0 = kbarsToCandles(kbars(pick(all, base, '2026-12-24', by)));
        let older = first(base, part0[0]!.time);
        let bars: Candle[] = aggregate(part0, 1440, 0, label);
        for (let i = 0; i < 4; i++) {
            const got = await loadOlderPart(req(c, older));
            older = got!.older;
            bars = joinDaily(got!.part, bars);
        }
        const whole = aggregate(kbarsToCandles(kbars(pick(all, older.from, '2026-12-24', by))), 1440, 0, label);
        expect(bars).toEqual(whole);
        // 離開再回來：快取的日 K 接回第一段也一樣
        expect(joinDaily(older.bars, aggregate(part0, 1440, 0, label))).toEqual(whole);
        expect(new Set(bars.map(b => b.time)).size).toBe(bars.length);
        // 查詢的日期首尾相接
        const ranges = m.post.mock.calls.map(call => call[1] as { start: string; end: string });
        expect(ranges.map(r => r.end)).toEqual([base, ...ranges.slice(0, -1).map(r => r.start)].map(d => shiftDate(d, -1)));
    });

    it.each(['calendar', 'trading'] as const)('期貨只算日盤的日 K：同一次回應就有，和一次查完只留日盤相同（伺服器依 %s 篩選）', async by => {
        const all = rows('2025-01-02', '2026-12-24', true, HOLIDAYS);
        m.post.mockImplementation(async (_path: string, body: { start: string; end: string }) => kbars(pick(all, body.start, body.end, by)));
        const label = labelOf(futures);
        const isDay = (t: number) => isDaySessionLabel('FUT', t);
        const minutes = (from: string) => kbarsToCandles(kbars(pick(all, from, '2026-12-24', by)));
        const day = (list: Candle[]) => aggregate(list.filter(b => isDay(b.time)), 1440, 0, label);
        let older = first('2026-11-23', minutes('2026-11-23')[0]!.time);
        let bars = day(minutes('2026-11-23'));
        for (let i = 0; i < 3; i++) {
            const got = await loadOlderPart({ ...req(futures, older), isDay });
            older = got!.older;
            bars = joinDaily(got!.dayPart!, bars);
        }
        expect(m.post).toHaveBeenCalledTimes(3);
        const whole = day(minutes(older.from));
        expect(bars).toEqual(whole);
        expect(joinDaily(cachedOlder(futures, '2026-11-23')!.dayBars!, day(minutes('2026-11-23')))).toEqual(whole);
        expect(whole.every(b => b.volume === 9 * 7)).toBe(true);
    });

    it('伺服器多回了交界之後的資料：不重複計算', async () => {
        const all = rows('2026-05-01', '2026-12-24', false);
        const part0 = pick(all, '2026-08-26', '2026-12-24', 'calendar');
        m.post.mockResolvedValue(kbars(pick(all, '2026-05-01', '2026-09-30', 'calendar')));
        const got = await loadOlderPart(req(stock, first('2026-08-26', part0[0]!.time)));
        expect(got!.part.at(-1)!.time).toBe(at('2026-08-25', 0));
        expect(got!.part.at(-1)!.volume).toBe(9 * 7);
    });

    it('每段天數與欄位：股票 120 天、期貨 35 天，商品欄位同 fetchKbars', async () => {
        m.post.mockResolvedValue(kbars(rows('2026-08-20', '2026-08-25', false)));
        await loadOlderPart(req(stock, first('2026-08-26', at('2026-08-26', 541))));
        expect(m.post.mock.calls[0]).toEqual(['/api/v1/data/kbars', {
            contract: { security_type: 'STK', region: 'TW', exchange: 'TSE', code: '2330', target_code: null }, start: '2026-04-28', end: '2026-08-25',
        }, { timeoutMs: 30_000 }]);
        await loadOlderPart(req(futures, first('2026-11-19', at('2026-11-19', 541))));
        expect(m.post.mock.calls[1]![1]).toMatchObject({ start: '2026-10-15', end: '2026-11-18' });
    });
});

describe('空的一段', () => {
    const start = first('2026-08-26', at('2026-08-26', 541));

    it('流量還有、連兩段都空才算最早', async () => {
        m.post.mockResolvedValue(kbars([]));
        const got = await loadOlderPart(req(stock, start));
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(got).toMatchObject({ part: [], older: { earliest: true, from: '2025-12-29' } });
    });

    it('中間停牌一段：再往前還有資料就接上，不說已經最早', async () => {
        m.post.mockResolvedValueOnce(kbars([])).mockResolvedValueOnce(kbars(rows('2026-04-01', '2026-04-10', false)));
        const got = await loadOlderPart(req(stock, start));
        expect(got!.older.earliest).toBe(false);
        expect(got!.part).toHaveLength(8);
    });

    it('流量用完或查不到：不當成最早，停下來', async () => {
        m.post.mockResolvedValue(kbars([]));
        m.usage.mockResolvedValueOnce(usage(10)).mockResolvedValueOnce(usage(100));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-used');
        vi.setSystemTime(Date.now() + 120_000);
        m.usage.mockReset().mockResolvedValueOnce(usage(10)).mockRejectedValue(new Error('500'));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-unknown');
    });
});

describe('停下來', () => {
    const start = first('2026-08-26', at('2026-08-26', 541));

    it.each([[100, 'quota-used'], [80, 'quota-low']] as const)('流量已用 %i%%：不送查詢', async (percent, stop) => {
        m.usage.mockResolvedValue(usage(percent));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe(stop);
        expect(m.post).not.toHaveBeenCalled();
    });

    it('查不到流量、額度未知：不送查詢', async () => {
        m.usage.mockRejectedValueOnce(new Error('timeout'));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-unknown');
        m.usage.mockResolvedValueOnce({ connections: 1, bytes: 0, limit_bytes: 0, remaining_bytes: 0 });
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-unknown');
        expect(m.post).not.toHaveBeenCalled();
    });

    it('查完流量剛好用完：整段不要（可能只有伺服器存過的幾天）', async () => {
        m.usage.mockResolvedValueOnce(usage(79)).mockResolvedValue(usage(100));
        m.post.mockResolvedValue(kbars(rows('2026-04-28', '2026-08-25', false)));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-used');
    });

    it('查完查不到流量：資料連續就收，中間有大段空缺就不收', async () => {
        m.usage.mockResolvedValueOnce(usage(10)).mockRejectedValueOnce(new Error('500'));
        m.post.mockResolvedValue(kbars(rows('2026-04-28', '2026-08-25', false)));
        expect((await loadOlderPart(req(stock, start)))!.part.length).toBeGreaterThan(80);
        vi.setSystemTime(Date.now() + 120_000);
        m.usage.mockResolvedValueOnce(usage(10)).mockRejectedValueOnce(new Error('500'));
        m.post.mockResolvedValue(kbars([...rows('2026-04-28', '2026-06-01', false), ...rows('2026-08-01', '2026-08-25', false)]));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('quota-unknown');
    });

    it('查詢失敗、回應格式不對：failed，只送一次', async () => {
        m.post.mockRejectedValueOnce(new Error('timeout'));
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('failed');
        m.post.mockResolvedValueOnce({ detail: 'x' });
        expect(await stopOf(loadOlderPart(req(stock, start)))).toBe('failed');
        expect(m.post).toHaveBeenCalledTimes(2);
    });
});

describe('同時只有一個請求', () => {
    it('換商品：等前一檔的回來才送，前一檔晚到的不交給圖', async () => {
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; })).mockResolvedValue(kbars(rows('2026-10-15', '2026-11-18', true)));
        let gone = false;
        const old = loadOlderPart(req(stock, first('2026-08-26', at('2026-08-26', 541)), () => gone));
        await vi.waitFor(() => expect(m.post).toHaveBeenCalledTimes(1));
        gone = true;
        const next = loadOlderPart(req(futures, first('2026-11-19', at('2026-11-19', 1))));
        const third = loadOlderPart(req(futures, first('2026-11-19', at('2026-11-19', 1)), () => true));
        await Promise.resolve();
        expect(m.post).toHaveBeenCalledTimes(1);
        answer(kbars(rows('2026-04-28', '2026-08-25', false)));
        expect(await old).toBeNull();
        expect((await next)!.part.length).toBeGreaterThan(20);
        expect(await third).toBeNull(); // 排隊時已取消：不送
        expect(m.post).toHaveBeenCalledTimes(2);
    });
});

describe('查詢途中換走：回來的存進快取，換回來不再查', () => {
    const start = first('2026-08-26', at('2026-08-26', 541));
    const part = () => kbars(rows('2026-04-28', '2026-08-25', false));
    /** 送出後就換走；回傳讓它回來並等它結束的函式 */
    async function leave(stale?: () => boolean, after?: () => void) {
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        let gone = false;
        const old = loadOlderPart({ ...req(stock, start, () => gone), stale });
        await vi.waitFor(() => expect(m.post).toHaveBeenCalledTimes(1));
        gone = true;
        after?.();
        return async (body: unknown) => { answer(body); expect(await old).toBeNull(); };
    }

    it('晚到的照樣聚合、存起來', async () => {
        const settle = await leave();
        await settle(part());
        const kept = cachedOlder(stock, '2026-08-26')!;
        expect(kept).toMatchObject({ from: '2026-04-28', base: '2026-08-26', seam: start.seam, earliest: false });
        expect(kept.bars).toHaveLength(rows('2026-04-28', '2026-08-25', false).length / 9);
    });

    it('換回來已經在排隊：用剛存的那一段，不送第二個；再往前才查下一段', async () => {
        const settle = await leave();
        const back = loadOlderPart(req(stock, start));
        await settle(part());
        const got = (await back)!;
        expect(got.older).toEqual(cachedOlder(stock, '2026-08-26'));
        expect(got.part).toEqual(got.older.bars);
        expect(m.post).toHaveBeenCalledTimes(1);
        m.post.mockResolvedValue(kbars(rows('2025-12-29', '2026-04-27', false)));
        await loadOlderPart(req(stock, got.older));
        expect(m.post.mock.calls[1]![1]).toMatchObject({ start: '2025-12-29', end: '2026-04-27' });
    });

    it('第一段的起點不同：不用剛存的那一段，照常查', async () => {
        const settle = await leave();
        const back = loadOlderPart(req(stock, { ...start, seam: start.seam + 60, firstTime: start.seam + 60 }));
        m.post.mockResolvedValue(part());
        await settle(part());
        expect(await back).not.toBeNull();
        expect(m.post).toHaveBeenCalledTimes(2);
    });

    it('等待期間換了伺服器位址：存在原來那一台的名下', async () => {
        const settle = await leave(undefined, () => { m.base = 'http://other'; });
        await settle(part());
        expect(cachedOlder(stock, '2026-08-26')).toBeNull();
        m.base = 'http://api';
        expect(cachedOlder(stock, '2026-08-26')?.from).toBe('2026-04-28');
    });

    it('起點已經變了、流量在途中用完、查詢失敗：都不存', async () => {
        await (await leave(() => true))(part());
        expect(olderCacheSizeForTest()).toBe(0);
        m.post.mockClear();
        await (await leave(undefined, () => { m.usage.mockResolvedValue(usage(100)); }))(part());
        expect(olderCacheSizeForTest()).toBe(0);
        m.usage.mockResolvedValue(usage(10));
        m.post.mockClear();
        await (await leave())({ detail: 'x' });
        expect(olderCacheSizeForTest()).toBe(0);
    });

    it('回來的是空的一段：換走後不再往前查，換回來從下一段接著查', async () => {
        const settle = await leave();
        await settle(kbars([]));
        expect(m.post).toHaveBeenCalledTimes(1);
        expect(cachedOlder(stock, '2026-08-26')).toMatchObject({ from: '2026-04-28', bars: [], earliest: false });
    });
});

describe('上限與快取', () => {
    it('股票到 1,095 天、期貨到 365 天為止', async () => {
        m.post.mockImplementation(async (_p: string, b: { start: string; end: string }) => kbars(rows(b.start, b.end, false)));
        for (const [c, base, last] of [[stock, '2026-08-26', '2023-12-25'], [futures, '2026-11-19', '2025-12-24']] as const) {
            let older = first(base, at(base, 541));
            let n = 0;
            while (!olderAtLimit(older, c.security_type)) {
                older = (await loadOlderPart(req(c, older)))!.older;
                n += 1;
            }
            expect(older.from).toBe(last);
            expect(n).toBe(c === stock ? 9 : 10);
            expect(older.bars.length).toBeLessThan(800);
        }
    });

    it('一路看過 60 檔，回到第一檔還在', () => {
        for (let i = 0; i < 60; i++) storeOlder({ ...stock, code: `C${i}` } as ContractBase, first('2026-08-26', 1));
        expect(cachedOlder({ ...stock, code: 'C0' } as ContractBase, '2026-08-26')?.base).toBe('2026-08-26');
    });

    it('每檔各一份、有檔數上限；起始日太舊就不沿用', () => {
        for (let i = 0; i < MAX_OLDER_SYMBOLS + 3; i++) storeOlder({ ...stock, code: `C${i}` } as ContractBase, first('2026-08-26', 1));
        expect(olderCacheSizeForTest()).toBe(MAX_OLDER_SYMBOLS);
        expect(cachedOlder({ ...stock, code: 'C0' } as ContractBase, '2026-08-26')).toBeNull();
        expect(cachedOlder({ ...stock, code: `C${MAX_OLDER_SYMBOLS + 2}` } as ContractBase, '2026-08-28')?.base).toBe('2026-08-26');
        expect(cachedOlder({ ...stock, code: `C${MAX_OLDER_SYMBOLS + 2}` } as ContractBase, '2026-09-10')).toBeNull();
    });
});
