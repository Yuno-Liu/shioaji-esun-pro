// 自選迷你走勢資料（lib/watch-sparkline-data.ts）：交易時段判斷（期貨日盤／夜盤、盤前、週末、跨午夜）、
// 時段內 K 棒篩選與抽樣、每檔每段一次的快取、假日補找、收盤後補讀、即時尾段、佇列上限、取消、重試間隔與計時器、
// 走勢的時間軸位置（xs：股票／指數 09:00–13:30、期貨日盤與夜盤）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ fetchKbars: vi.fn(), health: vi.fn() }));
vi.mock('../../lib/shioaji', () => ({ fetchKbars: m.fetchKbars, fetchHealth: m.health }));
// 每日查詢流量還有：空的結果就是沒有資料（流量用完見 watch-sparkline-us.test.ts）
vi.mock('../../lib/api', () => ({ apiGet: async () => ({ connections: 1, bytes: 1, limit_bytes: 100, remaining_bytes: 99 }), apiPost: async () => { throw new Error('不該呼叫'); } }));

import { RECOVERY_POLL_MS } from '../../lib/chart-history-recovery';
import type { ContractInfo } from '../../lib/types/contract';
import { wallClockToUtc } from '../../lib/utils/kbars';
import { resetBrokerRecoveryForTest } from './broker-recovery';
import {
    currentSparkKey,
    getSparklinePoints,
    getSparklineXs,
    recordSparkSnapshot,
    recordSparkTick,
    resetSparklinesForTest,
    retainSparkline,
    samplePoints,
    sessionBars,
    SPARK_CONCURRENCY,
    SPARK_MAX_POINTS,
    SPARK_RETRY_MS,
    sparkKey,
    sparklineQueueForTest,
    SPARK_REDRAW_MS,
    sparkSessionClosed,
    sparkTarget,
    subscribeSparklines,
    windowReference,
} from './watch-sparkline-data';

/** 台北時間設為系統時間（只假 Date，計時器另外指定） */
const at = (tw: string) => vi.setSystemTime(new Date(`${tw}+08:00`));
const w = (tw: string) => wallClockToUtc(tw);
const kbars = (rows: [string, number][]) => ({
    datetime: rows.map(r => r[0]),
    Close: rows.map(r => r[1]),
    Open: [], High: [], Low: [], Volume: [], Amount: [],
});
/** 從 from 起每分鐘一根（label＝分鐘結束），共 n 根，收盤 base+i */
function minutes(from: string, n: number, base = 100): [string, number][] {
    const t0 = w(from);
    return Array.from({ length: n }, (_, i) => [new Date((t0 + i * 60) * 1000).toISOString().slice(0, 19).replace('T', ' '), base + i]);
}
const stk = (code: string) => ({ code, security_type: 'STK' as const, exchange: 'TSE' as const, target_code: null });
const fut = (code = 'TXFR1') => ({ code, security_type: 'FUT' as const, exchange: 'TAIFEX' as const, target_code: null });
/** 標的是股票的期貨（root 決定有沒有夜盤） */
const stockFut = (root: string) => ({ ...fut(`${root}K6`), root, underlying_kind: 'S', underlying_code: '2330' });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const UP = { status: 'healthy', session_recovering: false };
const DOWN = { status: 'unhealthy', session_recovering: true };
const range = (call: number) => (m.fetchKbars.mock.calls[call] as unknown[]).slice(1, 3);

beforeEach(() => {
    resetSparklinesForTest();
    m.fetchKbars.mockReset();
    m.health.mockReset().mockResolvedValue(UP);
    resetBrokerRecoveryForTest();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    at('2026-11-04T10:00:00'); // 週三盤中
});
afterEach(() => {
    resetSparklinesForTest();
    vi.useRealTimers();
});

describe('sparkTarget（交易時段，不用日曆日）', () => {
    it('期貨：07:30 → 前一晚夜盤；10:00 → 日盤；14:00 → 剛收的日盤；21:00 與跨午夜 00:30 → 同一段夜盤', () => {
        expect(sparkTarget('FUT', w('2026-11-04T07:30'))).toEqual({ win: { start: w('2026-11-03T15:00'), end: w('2026-11-04T05:00'), night: true }, current: false });
        expect(sparkTarget('FUT', w('2026-11-04T10:00'))).toEqual({ win: { start: w('2026-11-04T08:45'), end: w('2026-11-04T13:45'), night: false }, current: true });
        expect(sparkTarget('FUT', w('2026-11-04T14:00')).win.start).toBe(w('2026-11-04T08:45'));
        const night = sparkTarget('FUT', w('2026-11-04T21:00'));
        expect(night).toEqual({ win: { start: w('2026-11-04T15:00'), end: w('2026-11-05T05:00'), night: true }, current: true });
        expect(sparkTarget('FUT', w('2026-11-05T00:30')).win).toEqual(night.win);
    });

    it('期貨週末與週一盤前 → 週五夜盤', () => {
        const friNight = w('2026-11-06T15:00');
        expect(sparkTarget('FUT', w('2026-11-07T03:00')).win.start).toBe(friNight); // 週六凌晨仍是週五夜盤（盤中）
        expect(sparkTarget('FUT', w('2026-11-07T10:00')).win.start).toBe(friNight);
        expect(sparkTarget('FUT', w('2026-11-08T20:00')).win.start).toBe(friNight);
        expect(sparkTarget('FUT', w('2026-11-09T07:00'))).toMatchObject({ win: { start: friNight }, current: false });
    });

    it.each([
        // 台積電期貨：夜盤 17:25 才開；黃金、匯率日盤到 16:15；東證 08:00 開盤
        ['FUT_LATE', '13:50', '08:45', false], ['FUT_LATE', '15:10', '08:45', false], ['FUT_LATE', '17:20', '08:45', false], ['FUT_LATE', '17:30', '17:25', true],
        ['FUT_LONG', '13:50', '08:45', true], ['FUT_LONG', '15:10', '08:45', true], ['FUT_LONG', '17:20', '08:45', false], ['FUT_LONG', '17:30', '17:25', true],
        ['FUT_TOPIX', '08:10', '08:00', true], ['FUT_TOPIX', '15:10', '08:00', true], ['FUT_TOPIX', '17:20', '08:00', false], ['FUT_TOPIX', '17:30', '17:25', true],
    ] as const)('%s 在 %s：畫 %s 開始的那一段', (kind, time, start, current) => {
        const got = sparkTarget(kind, w(`2026-11-04T${time}`));
        expect(got.win.start).toBe(w(`2026-11-04T${start}`));
        if (current) expect(got.current).toBe(true);
    });

    it('夜盤 17:25 才開的期貨：盤前是前一晚夜盤；週六、週日晚上到週一凌晨都是週五夜盤', () => {
        for (const kind of ['FUT_LATE', 'FUT_LONG', 'FUT_TOPIX'] as const) {
            expect(sparkTarget(kind, w('2026-11-04T07:30')).win.start).toBe(w('2026-11-03T17:25'));
            for (const t of ['2026-11-07T10:00', '2026-11-07T20:00', '2026-11-08T03:00', '2026-11-08T20:00', '2026-11-09T03:00', '2026-11-09T07:30']) {
                expect(sparkTarget(kind, w(t)), `${kind} ${t}`).toMatchObject({ win: { start: w('2026-11-06T17:25') }, current: false });
            }
        }
    });

    it('沒有夜盤的商品：晚上、跨午夜、隔天盤前都是最近一個日盤；週一盤前是週五日盤', () => {
        const start = (t: string) => sparkTarget('FUT', w(t), false).win.start;
        for (const t of ['2026-11-04T10:00', '2026-11-04T14:00', '2026-11-04T21:00', '2026-11-05T02:00', '2026-11-05T08:00']) {
            expect(start(t), t).toBe(w('2026-11-04T08:45'));
        }
        for (const t of ['2026-11-06T21:00', '2026-11-08T20:00', '2026-11-09T02:00', '2026-11-09T08:00']) {
            expect(start(t), t).toBe(w('2026-11-06T08:45'));
        }
        expect(sparkSessionClosed('FUT', w('2026-11-04T21:00'), false)).toBe(true);
    });

    it('股票：盤前 → 前一交易日；盤後 → 當日；週六、週日、週一盤前 → 週五', () => {
        expect(sparkTarget('STK', w('2026-11-04T08:30'))).toMatchObject({ win: { start: w('2026-11-03T09:00') }, current: false });
        expect(sparkTarget('STK', w('2026-11-04T20:00'))).toMatchObject({ win: { start: w('2026-11-04T09:00'), end: w('2026-11-04T13:30') }, current: true });
        for (const t of ['2026-11-07T10:00', '2026-11-08T10:00', '2026-11-09T08:00']) {
            expect(sparkTarget('STK', w(t))).toMatchObject({ win: { start: w('2026-11-06T09:00') }, current: false });
        }
    });

    it('快取鍵＝代碼＋時段起點；收盤（含寬限）判斷', () => {
        expect(currentSparkKey('2330', 'STK', w('2026-11-04T10:00'))).toBe(sparkKey('2330', w('2026-11-04T09:00')));
        expect(sparkSessionClosed('STK', w('2026-11-04T13:33'))).toBe(false);
        expect(sparkSessionClosed('STK', w('2026-11-04T13:35'))).toBe(true);
    });
});

describe('sessionBars／samplePoints', () => {
    it('只保留時段 (start, end+寬限] 內的有效收盤', () => {
        const win = sparkTarget('STK', w('2026-11-04T10:00')).win;
        const k = kbars([['2026-11-03 13:30:00', 5], ['2026-11-04 09:00:00', 6], ['2026-11-04 09:01:00', 10], ['2026-11-04 09:02:00', 0], ['2026-11-04 13:33:00', 11], ['2026-11-04 13:40:00', 12]]);
        expect(sessionBars(k as never, win).map(b => b.c)).toEqual([10, 11]);
    });

    it('超過上限時等距抽樣並保留最後一點', () => {
        const out = samplePoints(Array.from({ length: 300 }, (_, i) => i + 1));
        expect(out).toHaveLength(SPARK_MAX_POINTS);
        expect(out[0]).toBe(1);
        expect(out.at(-1)).toBe(300);
    });
});

describe('retainSparkline：時段', () => {
    it('期貨 07:30：只取前一晚夜盤（跨午夜兩側），不混入日盤；08:45 換段後重讀日盤', async () => {
        at('2026-11-04T07:30:00');
        m.fetchKbars.mockResolvedValueOnce(kbars([
            ['2026-11-03 10:00:00', 1], // 前一天日盤
            ['2026-11-03 15:01:00', 20], ['2026-11-03 23:59:00', 21], ['2026-11-04 00:01:00', 22], ['2026-11-04 05:00:00', 23],
        ]));
        const release = retainSparkline(fut());
        await flush();
        expect(range(0)).toEqual(['2026-11-03', '2026-11-04']);
        expect(getSparklinePoints('TXFR1', 'FUT')).toEqual([20, 21, 22, 23]);
        release();
        // 同一段：不再讀
        at('2026-11-04T08:40:00');
        retainSparkline(fut())();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        // 日盤開始：新鍵、只帶當日
        at('2026-11-04T09:00:00');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T08:46', 14, 300)));
        retainSparkline(fut())();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(range(1)).toEqual(['2026-11-04', '2026-11-04']);
        expect(getSparklinePoints('TXFR1', 'FUT')?.[0]).toBe(300);
    });

    it('期貨 21:00：只取當晚夜盤（不串前一晚夜盤與當日日盤）', async () => {
        at('2026-11-04T21:00:00');
        m.fetchKbars.mockResolvedValueOnce(kbars([
            ['2026-11-04 00:30:00', 1], ['2026-11-04 10:00:00', 2], ['2026-11-04 13:45:00', 3],
            ['2026-11-04 15:01:00', 30], ['2026-11-04 20:59:00', 31],
        ]));
        retainSparkline(fut());
        await flush();
        expect(range(0)).toEqual(['2026-11-04', '2026-11-05']);
        expect(getSparklinePoints('TXFR1', 'FUT')).toEqual([30, 31]);
    });

    it('期貨 00:30（夜盤中）：同一段；夜盤跨過 00:00 時鍵不變、走勢不清空', async () => {
        at('2026-11-04T23:58:00');
        m.fetchKbars.mockResolvedValueOnce(kbars([['2026-11-04 15:01:00', 30], ['2026-11-04 23:58:00', 31]]));
        const release = retainSparkline(fut());
        await flush();
        const before = currentSparkKey('TXFR1', 'FUT');
        at('2026-11-05T00:30:00');
        expect(currentSparkKey('TXFR1', 'FUT')).toBe(before);
        expect(getSparklinePoints('TXFR1', 'FUT')).toEqual([30, 31]);
        recordSparkTick('TXFR1', 'FUT', 32, w('2026-11-05T00:29:30'));
        expect(getSparklinePoints('TXFR1', 'FUT')).toEqual([30, 31, 32]);
        release();
        retainSparkline(fut())();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
    });

    it('股票週六：讀週五（範圍只有週五），成功後整個週末不再請求', async () => {
        at('2026-11-07T10:00:00');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-06T09:01', 270)));
        retainSparkline(stk('2330'))();
        await flush();
        expect(range(0)).toEqual(['2026-11-06', '2026-11-06']);
        expect(getSparklinePoints('2330')).toHaveLength(SPARK_MAX_POINTS);
        at('2026-11-08T20:00:00');
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
    });

    it('假日（最近一段沒有資料、不在盤中）：同一次排隊補找一次、顯示最近一段；仍沒有就不再重抓', async () => {
        at('2026-11-07T10:00:00'); // 週五休市
        m.fetchKbars.mockResolvedValueOnce(kbars([]));
        m.fetchKbars.mockResolvedValueOnce(kbars([...minutes('2026-11-04T09:01', 3, 10), ...minutes('2026-11-05T09:01', 3, 50)]));
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(range(1)).toEqual(['2026-11-01', '2026-11-06']);
        expect(getSparklinePoints('2330')).toEqual([50, 51, 52]);
        // 都沒有：保持空白直到時段鍵改變
        m.fetchKbars.mockResolvedValue(kbars([]));
        retainSparkline(stk('2317'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(4);
        at('2026-11-07T12:00:00');
        retainSparkline(stk('2317'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(4);
        expect(getSparklinePoints('2317')).toBeNull();
    });
});

describe('retainSparkline：夜盤開盤較晚或沒有夜盤的期貨', () => {
    const day = minutes('2026-11-04T08:46', 300, 500);

    it('台積電期貨收盤後（13:50）：直接讀當天日盤，只查一次；17:25 夜盤開始後換成夜盤', async () => {
        at('2026-11-04T13:50:00');
        m.fetchKbars.mockResolvedValue(kbars(day));
        const c = stockFut('CDF');
        const release = retainSparkline(c);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toHaveLength(SPARK_MAX_POINTS);
        release();
        // 夜盤剛開：還沒有 K 棒，不畫日盤；即時成交直接接出新的線
        at('2026-11-04T17:25:30');
        retainSparkline(c);
        await flush();
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toBeNull();
        recordSparkTick(c.code, 'FUT_LATE', 700, w('2026-11-04T17:25:40'));
        recordSparkTick(c.code, 'FUT_LATE', 701, w('2026-11-04T17:26:10'));
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toEqual([700, 701]);
    });

    it('沒有夜盤的股票期貨、股票選擇權：日盤讀過後收盤補一次，整晚到隔天盤前都不再查、線都在', async () => {
        for (const c of [stockFut('DHF'), { ...stockFut('DHO'), security_type: 'OPT' as const }]) {
            m.fetchKbars.mockClear();
            m.fetchKbars.mockResolvedValue(kbars(day));
            at('2026-11-04T10:00:00');
            retainSparkline(c)();
            await flush();
            for (const t of ['2026-11-04T15:10:00', '2026-11-04T20:00:00', '2026-11-05T02:00:00', '2026-11-05T08:00:00']) {
                at(t);
                const release = retainSparkline(c);
                await flush();
                await vi.advanceTimersByTimeAsync(2 * SPARK_RETRY_MS);
                expect(m.fetchKbars, t).toHaveBeenCalledTimes(2);
                release();
                expect(entryPoints(c.code), t).toHaveLength(SPARK_MAX_POINTS);
            }
        }
    });

    /** 沒有夜盤的商品的走勢（鍵只在日盤之間換） */
    const entryPoints = (code: string) => {
        const seen: (readonly number[] | null)[] = [];
        const now = Date.now();
        at('2026-11-04T12:00:00');
        seen.push(getSparklinePoints(code, 'FUT'));
        vi.setSystemTime(now);
        return seen[0];
    };

    it('看不出沒有夜盤的期貨（櫃買）：夜盤沒有 K 棒就畫當天日盤，一次查詢；一直可見時不重查，重新可見、過了間隔才再查', async () => {
        at('2026-11-04T20:00:00');
        m.fetchKbars.mockResolvedValue(kbars([['2026-11-04 04:59:00', 1], ...day]));
        const release = retainSparkline(fut('GTFK6'));
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(range(0)).toEqual(['2026-11-04', '2026-11-05']);
        const pts = getSparklinePoints('GTFK6', 'FUT')!;
        expect([pts[0], pts.at(-1)]).toEqual([500, 799]);
        expect(getSparklineXs('GTFK6', 'FUT')!.at(-1)).toBe(1); // 橫軸是日盤
        await vi.advanceTimersByTimeAsync(3 * SPARK_RETRY_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        release();
        retainSparkline(fut('GTFK6'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        retainSparkline(fut('GTFK6'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints('GTFK6', 'FUT')).toEqual(pts);
    });

    it('夜盤還沒有任何 K 棒、當天也沒有日盤資料（休市）：盤中維持空白、不往前多查', async () => {
        at('2026-11-04T20:00:00');
        m.fetchKbars.mockResolvedValue(kbars([['2026-11-04 03:00:00', 1], ['2026-11-04 04:59:00', 2]]));
        retainSparkline(fut())();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(getSparklinePoints('TXFR1', 'FUT')).toBeNull();
    });

    it('冷門契約夜盤第一筆成交：馬上清掉日盤的線、從新的成交畫起；K 棒還沒發布時也不換回日盤', async () => {
        at('2026-11-04T17:31:00');
        const c = stockFut('CDF');
        m.fetchKbars.mockResolvedValue(kbars(day));
        const release = retainSparkline(c);
        await flush();
        expect(getSparklinePoints(c.code, 'FUT_LATE')!.at(-1)).toBe(799);
        at('2026-11-04T17:33:10');
        recordSparkTick(c.code, 'FUT_LATE', 900, w('2026-11-04T17:33:10'));
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toBeNull(); // 只有一筆，還畫不出線，但日盤的線已經拿掉
        recordSparkTick(c.code, 'FUT_LATE', 901, w('2026-11-04T17:34:10'));
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toEqual([900, 901]);
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        // 過了間隔再讀：K 棒還沒有夜盤的，不能換回日盤
        await vi.advanceTimersByTimeAsync(SPARK_RETRY_MS);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toEqual([900, 901]);
        // 夜盤的 K 棒來了：接上
        m.fetchKbars.mockResolvedValue(kbars([...day, ...minutes('2026-11-04T17:34', 3, 900)]));
        await vi.advanceTimersByTimeAsync(SPARK_RETRY_MS);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(3);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toEqual([900, 901, 902]);
        release();
    });
});

describe('recordSparkSnapshot（App 在背景時錯過夜盤第一筆成交）', () => {
    it('快照的成交是夜盤的：清掉日盤的線；日盤的、還沒到的時間、沒有成交過的快照不動', async () => {
        at('2026-11-04T20:00:00');
        const c = stockFut('CDF');
        m.fetchKbars.mockResolvedValue(kbars(minutes('2026-11-04T08:46', 300, 500)));
        const release = retainSparkline(c);
        await flush();
        const day = getSparklinePoints(c.code, 'FUT_LATE');
        expect(day!.at(-1)).toBe(799);
        const snap = (datetime: string, total_volume = 10) => { recordSparkSnapshot(c.code, 'FUT_LATE', { datetime, close: 900, total_volume }); vi.advanceTimersByTime(SPARK_REDRAW_MS); };
        snap('2026-11-04T13:44:59.123000');
        snap('2026-11-05T04:59:59');
        snap('2026-11-04T19:50:00', 0);
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toBe(day);
        snap('2026-11-04T19:50:00');
        expect(getSparklinePoints(c.code, 'FUT_LATE')).toBeNull();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        release();
    });
});

describe('windowReference（虛線與顏色的參考價）', () => {
    const ms = (tw: string) => Date.parse(`${tw}+08:00`);
    const info = (over: Partial<ContractInfo>) => ({ ...fut(), reference: 80, update_date: '2026/11/04', ...over }) as ContractInfo;
    const tick = (date: string, time: string, close: number, chg: number) => ({ date, time, close: String(close), price_chg: String(chg) });
    const snap = (datetime: string, close: number, chg: number) => ({ datetime, close, change_price: chg });
    const dayWin = sparkTarget('FUT', w('2026-11-04T14:55')).win;
    const nightWin = sparkTarget('FUT', w('2026-11-04T21:00')).win;

    it('期貨 14:55 還畫日盤：用日盤的快照或成交推出的 100，不用已經換成夜盤的 80；都沒有就不知道', () => {
        const now = ms('2026-11-04T14:55:00');
        expect(windowReference(info({}), dayWin, { snapshot: snap('2026-11-04T13:44:59', 90, -10) }, now)).toBe(100);
        expect(windowReference(info({}), dayWin, { tick: tick('2026-11-04', '13:44:59', 90, -10) }, now)).toBe(100);
        expect(windowReference(info({}), dayWin, { tick: tick('2026-11-04', '14:55:00', 90, 10) }, now)).toBeUndefined();
    });

    it('夜盤：只用夜盤的報價，不用日期相同的合約參考價（可能是日盤時載入的）', () => {
        const now = ms('2026-11-04T21:00:00');
        expect(windowReference(info({}), nightWin, { tick: tick('2026-11-04', '20:59:00', 95, 5) }, now)).toBe(90);
        expect(windowReference(info({}), nightWin, { snapshot: snap('2026-11-04T10:00:00', 95, 5) }, now)).toBeUndefined();
    });

    it('股票 08:40 還畫昨天：用昨天的快照，不用今天的合約參考價；開盤後用今天的', () => {
        const stock = { ...stk('2330'), reference: 110, update_date: '2026/11/05' } as ContractInfo;
        const yesterday = sparkTarget('STK', w('2026-11-05T08:40')).win;
        const quote = { snapshot: snap('2026-11-04T13:30:00', 110, 10) };
        expect(windowReference(stock, yesterday, quote, ms('2026-11-05T08:40:00'))).toBe(100);
        expect(windowReference(stock, yesterday, {}, ms('2026-11-05T08:40:00'))).toBeUndefined();
        expect(windowReference(stock, sparkTarget('STK', w('2026-11-05T09:10')).win, quote, ms('2026-11-05T09:10:00'))).toBe(110);
    });

    it('指數：報價的參考價只用在它自己那一天', () => {
        const ind = { code: 'IX0001', security_type: 'IND' as const, exchange: 'TSE' as const, target_code: null };
        const win = sparkTarget('IND', w('2026-11-05T08:50')).win;
        const now = ms('2026-11-05T08:50:00');
        expect(windowReference(ind, win, { index: { date: '2026-11-05', time: '08:50:00', reference: '23000' } }, now)).toBeUndefined();
        expect(windowReference(ind, win, { index: { date: '2026-11-04', time: '13:33:00', reference: '22500' } }, now)).toBe(22500);
    });
});

describe('retainSparkline：快取、即時尾段與補讀', () => {
    it('每檔每段成功讀取一次，並通知訂閱者', async () => {
        m.fetchKbars.mockResolvedValue(kbars([['2026-11-04 09:01:00', 10], ['2026-11-04 09:02:00', 12]]));
        const listener = vi.fn();
        subscribeSparklines(listener);
        const release = retainSparkline(stk('2330'));
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(range(0)).toEqual(['2026-11-04', '2026-11-04']);
        expect(getSparklinePoints('2330')).toEqual([10, 12]);
        expect(listener).toHaveBeenCalled();
        release();
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
    });

    it('即時尾段：同一分鐘取代、新分鐘 append；早於最後一根 K、其他時段、無效價都略過；同一分鐘更新最後一根', async () => {
        at('2026-11-04T09:20:10');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 20)));
        retainSparkline(stk('2330'));
        await flush();
        const pts = () => getSparklinePoints('2330')!;
        expect(pts()).toHaveLength(20);
        expect(pts().at(-1)).toBe(119);
        recordSparkTick('2330', 'STK', 125, w('2026-11-04T09:19:30')); // label 09:20＝最後一根 → 更新它
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(pts()).toHaveLength(20);
        expect(pts().at(-1)).toBe(125);
        recordSparkTick('2330', 'STK', 130, w('2026-11-04T09:20:30')); // label 09:21 → append
        recordSparkTick('2330', 'STK', 131, w('2026-11-04T09:20:50')); // 同一分鐘 → 取代
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(pts()).toHaveLength(21);
        expect(pts().at(-1)).toBe(131);
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        recordSparkTick('2330', 'STK', 132, w('2026-11-04T09:21:05'));
        expect(pts()).toHaveLength(22);
        const snapshot = pts();
        recordSparkTick('2330', 'STK', 1, w('2026-11-04T09:05:00')); // 早於最後一根
        recordSparkTick('2330', 'STK', 1, w('2026-11-03T13:00:00')); // 前一段
        recordSparkTick('2330', 'STK', 0, w('2026-11-04T09:22:00'));
        recordSparkTick('2330', 'STK', 132, w('2026-11-04T09:21:30')); // 同價不變
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(pts()).toBe(snapshot);
    });

    it('即時成交很密：每檔每秒最多通知重畫一次，間隔結束時補畫最後一筆；不同檔互不等待', async () => {
        at('2026-11-04T09:20:10');
        m.fetchKbars.mockImplementation(async () => kbars(minutes('2026-11-04T09:01', 20)));
        retainSparkline(stk('2330'));
        retainSparkline(stk('2317'));
        await flush();
        const listener = vi.fn();
        subscribeSparklines(listener);
        const t = w('2026-11-04T09:20:30');
        recordSparkTick('2330', 'STK', 130, t); // 第一筆立即
        expect(listener).toHaveBeenCalledTimes(1);
        for (let i = 1; i <= 9; i++) {
            vi.advanceTimersByTime(100);
            recordSparkTick('2330', 'STK', 130 + i, t);
        }
        expect(listener).toHaveBeenCalledTimes(1);
        expect(getSparklinePoints('2330')!.at(-1)).toBe(130);
        recordSparkTick('2317', 'STK', 50, t);
        expect(listener).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(100);
        expect(listener).toHaveBeenCalledTimes(3);
        expect(getSparklinePoints('2330')!.at(-1)).toBe(139);
        vi.advanceTimersByTime(5 * SPARK_REDRAW_MS); // 沒有新成交就不再重畫
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it('盤中讀過的商品：收盤後重新 retain 補讀一次（每段最多 2 次）', async () => {
        at('2026-11-04T09:20:00');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 20)));
        retainSparkline(stk('2330'))();
        await flush();
        at('2026-11-04T12:00:00');
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        at('2026-11-04T13:40:00');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 270)));
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints('2330')).toHaveLength(SPARK_MAX_POINTS);
        at('2026-11-04T20:00:00');
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
    });

    it('盤後才第一次讀：不補讀', async () => {
        at('2026-11-04T14:00:00');
        m.fetchKbars.mockResolvedValue(kbars(minutes('2026-11-04T09:01', 270)));
        retainSparkline(stk('2330'))();
        await flush();
        at('2026-11-04T15:00:00');
        retainSparkline(stk('2330'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
    });

    it('盤中資料不足 2 根：列一直可見時，SPARK_RETRY_MS 到期由計時器重新排隊；釋放後計時取消', async () => {
        at('2026-11-04T09:00:30');
        m.fetchKbars.mockResolvedValueOnce(kbars([['2026-11-04 09:01:00', 10]]));
        const release = retainSparkline(stk('2330'));
        await flush();
        expect(getSparklinePoints('2330')).toBeNull();
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 15)));
        await vi.advanceTimersByTimeAsync(SPARK_RETRY_MS);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints('2330')).toHaveLength(15);
        release();
        // 釋放後：失敗也不由計時器重試
        m.fetchKbars.mockRejectedValue(new Error('500'));
        const r2 = retainSparkline(stk('2317'));
        await flush();
        r2();
        await vi.advanceTimersByTimeAsync(SPARK_RETRY_MS * 2);
        expect(m.fetchKbars).toHaveBeenCalledTimes(3);
    });
});

describe('retainSparkline：佇列', () => {
    it(`同時最多 ${SPARK_CONCURRENCY} 個；完成一個才啟動下一個；最後一個持有者釋放時取消未開始的請求`, async () => {
        const resolvers: ((v: unknown) => void)[] = [];
        m.fetchKbars.mockImplementation(() => new Promise(r => { resolvers.push(r); }));
        at('2026-11-04T13:40:00'); // 收盤後：沒資料也不重試、不補找以外的請求
        const releases = ['1', '2', '3', '4'].map(c => retainSparkline(stk(c)));
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(sparklineQueueForTest()).toEqual({ queued: 2, inflight: 2 });
        // 第 4 檔兩個持有者：釋放一個仍在排隊
        const extra = retainSparkline(stk('4'));
        releases[3]!();
        expect(sparklineQueueForTest().queued).toBe(2);
        extra();
        expect(sparklineQueueForTest().queued).toBe(1);
        const two = kbars(minutes('2026-11-04T09:01', 2));
        resolvers[0]!(two);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(3);
        expect((m.fetchKbars.mock.calls[2] as unknown[])[0]).toMatchObject({ code: '3' });
        resolvers[1]!(two);
        resolvers[2]!(two);
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(3);
        expect(sparklineQueueForTest()).toEqual({ queued: 0, inflight: 0 });
        releases.forEach(r => r());
    });

    it('失敗：等 SPARK_RETRY_MS 才重試；同步拋錯不卡住佇列', async () => {
        m.fetchKbars.mockImplementationOnce(() => { throw new Error('boom'); });
        retainSparkline(stk('A'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(sparklineQueueForTest()).toEqual({ queued: 0, inflight: 0 });
        retainSparkline(stk('A'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        vi.setSystemTime(Date.now() + SPARK_RETRY_MS);
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 3)));
        retainSparkline(stk('A'))();
        await flush();
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(getSparklinePoints('A')).toEqual([100, 101, 102]);
    });

    it('取消排隊後還原原狀態：之後可見時重新排隊', async () => {
        const resolvers: ((v: unknown) => void)[] = [];
        m.fetchKbars.mockImplementation(() => new Promise(r => { resolvers.push(r); }));
        retainSparkline(stk('1'));
        retainSparkline(stk('2'));
        retainSparkline(stk('3'))();
        expect(sparklineQueueForTest().queued).toBe(0);
        const again = retainSparkline(stk('3'));
        expect(sparklineQueueForTest().queued).toBe(1);
        again();
    });
});

describe('券商斷線恢復後補查', () => {
    const LOST = new Error('500 SolClient: NotReady, SessionNotEstablished');
    const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const asked = () => m.fetchKbars.mock.calls.map(c => (c[0] as { code: string }).code);
    const bars = () => kbars(minutes('2026-11-04T09:01:00', 5));
    const release: (() => void)[] = [];
    const show = (code: string) => { const off = retainSparkline(stk(code)); release.push(off); return off; };
    // 讓等待恢復的迴圈結束，不留到下一個測試
    afterEach(async () => { release.splice(0).forEach(off => off()); await wait(4 * RECOVERY_POLL_MS); });

    it('失敗的列：恢復後很快就有線，不必等 15 分鐘；各查一次、錯開送出；已經有線的不多查', async () => {
        m.health.mockResolvedValue(DOWN);
        m.fetchKbars.mockImplementation(async (c: { code: string }) => { if (c.code === 'A0') return bars(); throw LOST; });
        for (const code of ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6']) show(code);
        await wait(2 * RECOVERY_POLL_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(7);
        const at: number[] = [];
        m.fetchKbars.mockReset().mockImplementation(async () => { at.push(Date.now()); return bars(); });
        m.health.mockResolvedValue(UP);
        await wait(3 * RECOVERY_POLL_MS);
        expect(asked().sort()).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6']);
        for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(400);
        expect(getSparklinePoints('A6')).toHaveLength(5);
        const health = m.health.mock.calls.length;
        await wait(SPARK_RETRY_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(6);
        expect(m.health).toHaveBeenCalledTimes(health); // 沒有在等的就不再問
    });

    it('不可見的列：恢復時不查，之後可見才查', async () => {
        m.health.mockResolvedValue(DOWN);
        m.fetchKbars.mockRejectedValue(LOST);
        show('2330')();
        await wait(RECOVERY_POLL_MS);
        m.fetchKbars.mockReset().mockResolvedValue(bars());
        m.health.mockResolvedValue(UP);
        await wait(4 * RECOVERY_POLL_MS);
        expect(m.fetchKbars).not.toHaveBeenCalled();
        show('2330');
        await wait(RECOVERY_POLL_MS);
        expect(getSparklinePoints('2330')).toHaveLength(5);
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
    });

    it('恢復後又失敗：不連續重打，等 SPARK_RETRY_MS 或下一次斷線恢復', async () => {
        m.fetchKbars.mockRejectedValue(LOST);
        show('2330');
        await wait(SPARK_RETRY_MS / 2);
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        m.health.mockResolvedValue(DOWN);
        await wait(2 * RECOVERY_POLL_MS);
        m.health.mockResolvedValue(UP);
        await wait(2 * RECOVERY_POLL_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(3);
    });

    it('恢復後排到了、還沒送出就離開畫面：再可見時照樣查', async () => {
        m.health.mockResolvedValue(DOWN);
        m.fetchKbars.mockRejectedValue(LOST);
        const off = show('2330');
        await wait(RECOVERY_POLL_MS);
        // 兩個慢的占住佇列
        m.fetchKbars.mockReset().mockImplementation((c: { code: string }) => (c.code === '2330' ? Promise.resolve(bars()) : new Promise(resolve => setTimeout(() => resolve(bars()), 60_000))));
        show('B1');
        show('B2');
        m.health.mockResolvedValue(UP);
        await wait(2 * RECOVERY_POLL_MS);
        expect(sparklineQueueForTest()).toEqual({ queued: 1, inflight: 2 });
        off();
        await wait(60_000);
        expect(asked()).toEqual(['B1', 'B2']);
        show('2330');
        await wait(2 * RECOVERY_POLL_MS);
        expect(asked()).toEqual(['B1', 'B2', '2330']);
    });

    it('恢復後又失敗，15 分鐘後讀到了：不再問伺服器狀態', async () => {
        m.fetchKbars.mockRejectedValue(LOST);
        show('C1');
        await wait(SPARK_RETRY_MS / 2);
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        m.fetchKbars.mockReset().mockResolvedValue(bars());
        await wait(SPARK_RETRY_MS / 2 + 2 * RECOVERY_POLL_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(1);
        expect(getSparklinePoints('C1')).toHaveLength(5);
        const health = m.health.mock.calls.length;
        await wait(6 * RECOVERY_POLL_MS);
        expect(m.health).toHaveBeenCalledTimes(health);
    });

    it('斷線超過兩次重試間隔：恢復時每列只排一次，離開畫面後就不送出', async () => {
        m.health.mockResolvedValue(DOWN);
        m.fetchKbars.mockRejectedValue(LOST);
        const off = show('C2');
        show('C3');
        await wait(2 * SPARK_RETRY_MS + 2 * RECOVERY_POLL_MS);
        expect(m.fetchKbars).toHaveBeenCalledTimes(6); // 兩列各三次
        // 兩個慢的占住佇列
        m.fetchKbars.mockReset().mockImplementation((c: { code: string }) => (c.code.startsWith('B') ? new Promise(resolve => setTimeout(() => resolve(bars()), 60_000)) : Promise.resolve(bars())));
        show('B1');
        show('B2');
        m.health.mockResolvedValue(UP);
        await wait(3 * RECOVERY_POLL_MS);
        expect(sparklineQueueForTest()).toEqual({ queued: 2, inflight: 2 });
        off();
        expect(sparklineQueueForTest()).toEqual({ queued: 1, inflight: 2 });
        await wait(60_000);
        expect(asked()).toEqual(['B1', 'B2', 'C3']);
    });

    it('伺服器正常時的失敗（逾時）：照舊等 SPARK_RETRY_MS，伺服器狀態只問一次', async () => {
        m.fetchKbars.mockRejectedValue(new Error('timeout'));
        show('2330');
        show('2317');
        await wait(SPARK_RETRY_MS - 1_000);
        expect(m.fetchKbars).toHaveBeenCalledTimes(2);
        expect(m.health).toHaveBeenCalledTimes(1);
        await wait(2_000);
        expect(m.fetchKbars).toHaveBeenCalledTimes(4);
    });
});

describe('時間軸位置 xs（橫軸固定為交易時段）', () => {
    const ind = (code = 'IX0001') => ({ code, security_type: 'IND' as const, exchange: 'TSE' as const, target_code: null });
    const xs = () => getSparklineXs('IX0001', 'IND');

    it('盤中：每點＝(label − 09:00)／(13:30 − 09:00)，只畫到現在；即時尾段 append 時往右延伸；不足 2 點為 null', async () => {
        at('2026-11-04T09:00:30');
        m.fetchKbars.mockResolvedValueOnce(kbars([['2026-11-04 09:01:00', 10]]));
        retainSparkline(ind('IX0043'));
        await flush();
        expect(getSparklineXs('IX0043', 'IND')).toBeNull();

        at('2026-11-04T09:20:10');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T09:01', 20)));
        retainSparkline(ind());
        await flush();
        expect(xs()).toHaveLength(20);
        expect(xs()![0]).toBeCloseTo(1 / 270, 10);
        expect(xs()!.at(-1)).toBeCloseTo(20 / 270, 10);
        recordSparkTick('IX0001', 'IND', 130, w('2026-11-04T09:20:30')); // label 09:21 → append
        expect(getSparklinePoints('IX0001', 'IND')).toHaveLength(21);
        expect(xs()).toHaveLength(21);
        expect(xs()!.at(-1)).toBeCloseTo(21 / 270, 10);
        recordSparkTick('IX0001', 'IND', 131, w('2026-11-04T09:20:50')); // 同一分鐘：位置不變
        vi.advanceTimersByTime(SPARK_REDRAW_MS);
        expect(xs()).toHaveLength(21);
        expect(xs()!.at(-1)).toBeCloseTo(21 / 270, 10);
    });

    it('收盤後：抽樣後仍與點一一對應、遞增；收盤寬限內的 label 夾在 1', async () => {
        at('2026-11-04T14:00:00');
        m.fetchKbars.mockResolvedValueOnce(kbars([...minutes('2026-11-04T09:01', 270), ['2026-11-04 13:33:00', 500]]));
        retainSparkline(ind());
        await flush();
        const pts = getSparklinePoints('IX0001', 'IND')!;
        expect(pts).toHaveLength(SPARK_MAX_POINTS);
        expect(pts.at(-1)).toBe(500);
        expect(xs()).toHaveLength(SPARK_MAX_POINTS);
        expect(xs()![0]).toBeCloseTo(1 / 270, 10);
        expect(xs()!.at(-1)).toBe(1);
        expect(xs()!.every((x, i, a) => x >= 0 && x <= 1 && (i === 0 || x > a[i - 1]!))).toBe(true);
    });

    it('期貨：日盤 08:45–13:45、跨午夜的夜盤 15:00–05:00 各自為時間軸', async () => {
        at('2026-11-04T10:00:00');
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-04T08:46', 75, 300))); // 08:46–10:00
        const releaseDay = retainSparkline(fut());
        await flush();
        const day = getSparklineXs('TXFR1', 'FUT')!;
        expect(day[0]).toBeCloseTo(1 / 300, 10);
        expect(day.at(-1)).toBeCloseTo(75 / 300, 10);
        releaseDay();

        at('2026-11-05T00:30:00');
        m.fetchKbars.mockResolvedValueOnce(kbars([['2026-11-04 15:01:00', 30], ['2026-11-04 23:58:00', 31]]));
        retainSparkline(fut());
        await flush();
        recordSparkTick('TXFR1', 'FUT', 32, w('2026-11-05T00:29:30')); // label 00:30
        const night = getSparklineXs('TXFR1', 'FUT')!;
        expect(getSparklinePoints('TXFR1', 'FUT')).toEqual([30, 31, 32]);
        [1, 538, 570].forEach((min, i) => expect(night[i]).toBeCloseTo(min / 840, 10));
    });

    it('假日補找：以實際顯示的時段（較早的一段）計算位置', async () => {
        at('2026-11-07T10:00:00'); // 週六；週五休市
        m.fetchKbars.mockResolvedValueOnce(kbars([]));
        m.fetchKbars.mockResolvedValueOnce(kbars(minutes('2026-11-05T09:01', 3, 50)));
        retainSparkline(ind())();
        await flush();
        expect(getSparklinePoints('IX0001', 'IND')).toEqual([50, 51, 52]);
        expect(xs()).toHaveLength(3);
        xs()!.forEach((x, i) => expect(x).toBeCloseTo((i + 1) / 270, 10));
    });
});
