// 日 K 往左載入更早的資料（圖表端）：只由使用者的平移觸發、一次手勢最多一段、指標根數不夠時自動載入且夠了就停、
// 看到的那幾根不動、失敗與流量停下來不重試、換商品／週期不用晚到的、離開再回來沿用、第一段隔天重抓仍接得上。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

type Range = { from: number; to: number };
const m = vi.hoisted(() => {
    /** 時間軸：以右端定位（同程式庫），資料加在前面時看到的那幾根不變 */
    const view = { width: 300, count: 0, fromRight: 80, toRight: -2, sets: [] as { from: number; to: number }[], subs: new Set<(r: unknown) => void>() };
    const range = () => ({ from: view.count - view.fromRight, to: view.count - view.toRight });
    const put = (r: Range) => { view.fromRight = view.count - r.from; view.toRight = view.count - r.to; };
    const tell = () => { for (const fn of [...view.subs]) fn(range()); };
    /** 換資料（同程式庫 5.2）：右邊多一根時，最新一根不在畫面上就停在原來那幾根，途中先通知往左一根；左邊少一根也通知往左 */
    const resize = (count: number, added: number) => {
        if (view.count > 0 && added > 0 && view.toRight > 1) { view.fromRight += added; view.toRight += added; tell(); }
        for (const next of added > 0 && count - added < view.count ? [view.count + added, count] : [count]) {
            const old = view.count;
            view.count = next;
            if (old > 0 && next !== old) tell();
        }
    };
    const timeScale = {
        subscribeVisibleLogicalRangeChange: (fn: (r: unknown) => void) => { view.subs.add(fn); },
        subscribeSizeChange: () => undefined,
        fitContent: () => { put({ from: 0, to: view.count }); },
        // 程式庫下一格才套用（沒有 requestAnimationFrame 的測試馬上套用）
        setVisibleLogicalRange: (r: Range) => {
            view.sets.push(r);
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { put(r); tell(); });
            else put(r);
        },
        getVisibleLogicalRange: () => (view.count > 0 ? range() : null),
        coordinateToLogical: (x: number) => x / 20 + range().from,
        logicalToCoordinate: (l: number) => (l - range().from) * 20,
        width: () => view.width,
    };
    const series = (type: unknown) => ({
        type, data: [] as { time: number }[], hist: [] as { time: number }[][],
        setData(d: { time: number }[]) {
            const last = this.data.at(-1)?.time ?? Infinity;
            this.data = d; this.hist.push(d);
            if (type === 'Candlestick') resize(d.length, d.filter(b => b.time > last).length);
        },
        update: vi.fn(function (this: { data: { time: number }[] }, b: { time: number }) {
            if (type === 'Candlestick' && b.time > (this.data.at(-1)?.time ?? Infinity)) { this.data = [...this.data, b]; resize(view.count + 1, 1); }
        }), applyOptions: () => undefined, createPriceLine: () => ({ applyOptions: () => undefined }), removePriceLine: () => undefined,
        attachPrimitive: () => undefined, detachPrimitive: () => undefined, priceToCoordinate: () => 10, coordinateToPrice: () => 1000,
        priceScale: () => ({ applyOptions: () => undefined }), dataByIndex(i: number) { return this.data[i]; },
    });
    const all: ReturnType<typeof series>[] = [];
    const chart = {
        addSeries: (type: unknown) => { const s = series(type); all.push(s); return s; },
        removeSeries: () => undefined, panes: () => [], removePane: () => undefined, priceScale: () => ({ applyOptions: () => undefined }),
        timeScale: () => timeScale, subscribeCrosshairMove: () => undefined, setCrosshairPosition: vi.fn(), clearCrosshairPosition: () => undefined, remove: () => undefined,
    };
    return { view, range, put, all, chart, createChart: vi.fn(() => chart), fetchHistory: vi.fn(), post: vi.fn(), percent: 10, gate: { resumeSeq: 0 }, ticks: new Set<(tk: unknown) => void>(), rev: 0 };
});

vi.mock('lightweight-charts', () => ({
    BaselineSeries: 'Baseline', CandlestickSeries: 'Candlestick', HistogramSeries: 'Histogram', LineSeries: 'Line',
    ColorType: { Solid: 'solid' }, CrosshairMode: { Normal: 0 }, LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
    PriceScaleMode: { Normal: 0, Logarithmic: 1 }, TrackingModeExitMode: { OnTouchEnd: 0 }, createChart: m.createChart,
}));
vi.mock('../../lib/chart-history', () => ({ nextChartHistoryRevision: () => ++m.rev }));
vi.mock('../lib/chart-history-cache', () => ({ fetchMobileChartHistory: m.fetchHistory }));
vi.mock('../../lib/api', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/api')>()),
    apiGet: async () => ({ connections: 1, bytes: m.percent, limit_bytes: 100, remaining_bytes: 100 - m.percent }),
    apiPost: m.post,
}));
vi.mock('../../lib/stream', () => ({ onAnyTick: (fn: (tk: unknown) => void) => { m.ticks.add(fn); return () => { m.ticks.delete(fn); }; }, onUsTickStreamReset: () => () => undefined, streamConnectionEpoch: () => 1 }));
vi.mock('../hooks/use-resume-gate', () => ({ useResumeGate: () => m.gate }));
vi.mock('../../hooks/use-stream', () => ({ useQuote: () => undefined, useStreamStatus: () => 'live' }));
vi.mock('../../lib/theme-store', () => ({
    useThemeSettings: () => ({}), themeKey: () => 'dark-tw',
    getChartColors: () => ({ up: '#f00', upVol: '#f008', down: '#0f0', downVol: '#0f08', text: '#888', grid: '#111', crosshair: '#36f', border: '#222', labelBg: '#000' }),
}));
vi.mock('../lib/mobile-store', () => ({ openTicket: vi.fn(), openOrderAction: vi.fn() }));
vi.mock('./chart-fills', () => ({ ChartFills: () => null }));

import { nowWallClockUtc } from '../../lib/utils/kbars';
import { resetOlderForTest, shiftDate } from '../lib/chart-daily-older';
import { resetHistoryEntriesForTest } from '../lib/chart-history-freshness';
import type { ChartPeriod } from '../lib/chart-ranges';
import { resetIndicatorSettingsForTest, setIndicatorSettings } from '../lib/mobile-indicators';
import { AUTO_OLDER_DELAY_MS, TradeChart } from './trade-chart';

const stock = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', currency: 'TWD', limit_up: 1175, limit_down: 963, reference: 1070, day_trade: 'Yes' } as unknown as ContractInfo;

/** 每個平日兩根 1 分 K */
function kbars(start: string, end: string, empty = false) {
    const datetime: string[] = [];
    if (!empty) for (let d = start; d <= end; d = shiftDate(d, 1)) if (![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) datetime.push(`${d} 09:01:00`, `${d} 13:30:00`);
    const v = datetime.map((_, i) => 1000 + (i % 50));
    return { datetime, Open: v, High: v.map(x => x + 2), Low: v.map(x => x - 2), Close: v, Volume: v.map(() => 5), Amount: v.map(() => 0) };
}
const ma = (...periods: number[]) => setIndicatorSettings({ version: 1, volume: true, items: periods.map((period, i) => ({ id: `ma${period}`, type: 'sma', params: { period }, color: i })) });

let view: ReactTestRenderer | undefined;
const nodeMock = () => ({ clientHeight: 300, getBoundingClientRect: () => ({ top: 0, left: 0 }) });
const flush = async (ms = 20) => { for (let i = 0; i < 6; i++) await act(async () => { vi.advanceTimersByTime(ms); }); };
async function render(contract = stock, period: ChartPeriod = '1D') {
    const el = createElement(TradeChart, { code: contract.code, contract, period, lines: [] });
    await act(async () => { if (view) view.update(el); else view = create(el, { createNodeMock: nodeMock }); });
    await flush();
}
/** 打開夠久，指標根數不夠時可以自動載入 */
const stay = async () => { await flush(AUTO_OLDER_DELAY_MS / 6); await flush(); };
const unmount = async () => { await act(async () => view?.unmount()); view = undefined; };
const wrap = (): ReactTestInstance => view!.root.findByProps({ 'data-testid': 'trade-chart' });
const status = () => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === 'chart-older').map(n => {
    const text = (x: ReactTestInstance | string): string => (typeof x === 'string' ? x : x.children.map(c => text(c as ReactTestInstance)).join(''));
    return text(n);
}).join('');
const retry = () => view!.root.findAll(n => n.type === 'button' && n.props['data-testid'] === 'chart-older-retry')[0];
const main = () => m.all.filter(s => s.type === 'Candlestick').at(-1)!;
const at = (x: number, y = 100) => ({ pointerType: 'touch', button: 0, clientX: x, clientY: y, pointerId: 1 });
/** 手指拖移到 range */
async function pan(to: Range) {
    await act(async () => {
        wrap().props.onPointerDown(at(10));
        wrap().props.onPointerMove(at(60));
        m.put(to);
        for (const fn of [...m.view.subs]) fn(to);
    });
}
const lift = async () => { await act(async () => { wrap().props.onPointerUp(at(60)); }); };
/** 慣性捲動：沒有手指，只有範圍改變 */
const fling = async (to: Range) => { await act(async () => { m.put(to); for (const fn of [...m.view.subs]) fn(to); }); };
/** 手指從圖表上捲動頁面：瀏覽器收走觸控，圖沒有移動 */
const pageScroll = async () => { await act(async () => { wrap().props.onPointerDown(at(10)); wrap().props.onPointerMove(at(10, 160)); wrap().props.onPointerCancel(at(10, 160)); }); };
/** 回到前景後的重抓 */
const refresh = async () => { m.gate = { resumeSeq: m.gate.resumeSeq + 1 }; await render(); };
/** 重抓不馬上回：回傳讓它完成（true）或失敗（false）的函式 */
function holdRefresh() {
    let settle!: (ok: boolean) => void;
    m.fetchHistory.mockImplementationOnce((_c: unknown, start: string, end: string) => new Promise((ok, no) => { settle = good => (good ? ok(kbars(start, end)) : no(new Error('timeout'))); }));
    return async (good: boolean) => { await act(async () => { settle(good); }); await flush(); };
}
/** 自己控制畫面的每一格：回傳跑下一格的函式 */
function stubFrames() {
    let queue: (() => void)[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => queue.push(fn));
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    return async () => { await act(async () => { const now = queue; queue = []; for (const fn of now) fn(); }); await flush(); };
}
const tick = async (date: string) => { await act(async () => { for (const fn of [...m.ticks]) fn({ code: '2330', date, time: '09:01:00', close: '1100', volume: 1, total_volume: 1, tick_type: 1 }); }); await flush(40); };
function stubDocument(visibilityState: 'hidden' | 'visible') {
    const fns = new Set<() => void>();
    const doc = { visibilityState, addEventListener: (t: string, f: () => void) => { if (t === 'visibilitychange') fns.add(f); }, removeEventListener: (_t: string, f: () => void) => { fns.delete(f); } };
    vi.stubGlobal('document', doc);
    const show = async (state: 'hidden' | 'visible') => { doc.visibilityState = state; await act(async () => { for (const f of [...fns]) f(); }); await flush(); };
    return { fns, show };
}
const ranges = () => m.post.mock.calls.map(c => { const b = c[1] as { start: string; end: string }; return [b.start, b.end]; });

const storage = new Map<string, string>();
beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 24, 3));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); }, removeItem: (k: string) => { storage.delete(k); } });
    storage.clear();
    resetIndicatorSettingsForTest();
    ma(5, 20);
    resetOlderForTest();
    resetHistoryEntriesForTest();
    m.all.length = 0;
    Object.assign(m.view, { width: 300, count: 0, fromRight: 80, toRight: -2, sets: [] });
    m.view.subs.clear();
    m.percent = 10;
    m.gate = { resumeSeq: 0 };
    m.fetchHistory.mockReset().mockImplementation(async (_c: unknown, start: string, end: string) => kbars(start, end));
    m.post.mockReset().mockImplementation(async (_p: string, b: { start: string; end: string }) => kbars(b.start, b.end));
});
afterEach(async () => {
    await unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('往左捲動', () => {
    it('打開時不載入；捲到左緣才載入一段，接在前面且看到的那幾根不動', async () => {
        await render();
        expect(m.post).not.toHaveBeenCalled();
        expect(status()).toBe('已載入到 2026/08/26');
        const before = main().data;
        await fling({ from: 0, to: 80 }); // 不是使用者造成的範圍改變
        expect(m.post).not.toHaveBeenCalled();
        await pan({ from: 40, to: 90 });
        expect(m.post).not.toHaveBeenCalled();
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await pan({ from: 3.4, to: 60.4 });
        await flush();
        expect(status()).toBe('載入更早的資料…');
        const shown = () => { const r = m.range(); return main().data.slice(Math.floor(r.from), Math.floor(r.to)).map(b => b.time); };
        const seen = shown();
        m.view.sets.length = 0;
        await act(async () => { answer(kbars('2026-04-28', '2026-08-25')); });
        await flush();
        expect(ranges()).toEqual([['2026-04-28', '2026-08-25']]);
        expect(shown()).toEqual(seen);
        expect(m.view.sets).toEqual([]); // 不重設範圍，不打斷慣性捲動
        expect(main().data.slice(-before.length)).toEqual(before);
        expect(new Set(main().data.map(b => b.time)).size).toBe(main().data.length);
        expect(status()).toBe('已載入到 2026/04/28');
        expect(m.createChart).toHaveBeenCalledTimes(1);
    });

    it('一次快速滑動只載入一段；再滑一次才有下一段；輕點不算', async () => {
        m.createChart.mockClear();
        await render();
        await act(async () => { wrap().props.onPointerDown(at(100)); wrap().props.onPointerUp(at(100)); });
        await fling({ from: 2, to: 60 }); // 輕點之後外框改變
        await flush();
        expect(m.post).not.toHaveBeenCalled();
        await pan({ from: 2, to: 60 });
        await lift();
        await fling({ from: -20, to: 40 });
        await fling({ from: -40, to: 20 });
        await flush();
        await fling({ from: 1, to: 60 }); // 載入後慣性繼續到新的左緣
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
        await pan({ from: -3, to: 57 });
        await flush();
        expect(ranges()).toEqual([['2026-04-28', '2026-08-25'], ['2025-12-29', '2026-04-27']]);
    });

    it('接上後索引都變大：繼續往左拖到新的左緣仍會載入', async () => {
        await render();
        await pan({ from: -30, to: 30 });
        await flush();
        await pan({ from: 10, to: 70 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
    });

    it('在左緣附近往較新的方向拖：不載入', async () => {
        await render();
        await pan({ from: 9, to: 89 });
        await flush();
        expect(m.post).not.toHaveBeenCalled();
    });

    it('滾輪也算使用者的操作', async () => {
        await render();
        await act(async () => { wrap().props.onWheelCapture(); });
        await fling({ from: 0, to: 80 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('其他週期、組合商品沒有這個功能', async () => {
        await render(stock, '60m');
        await pan({ from: 0, to: 40 });
        await flush();
        expect(status()).toBe('');
        await render({ ...stock, code: 'COMBO', combo: { legs: [], combo_type: 'x' } } as unknown as ContractInfo);
        await pan({ from: 0, to: 40 });
        await flush();
        expect(status()).toBe('');
        expect(m.post).not.toHaveBeenCalled();
    });

    it('資訊列：和最新一根不同年時寫年份', async () => {
        await render();
        for (let i = 0; i < 2; i++) { await pan({ from: 2, to: 60 }); await lift(); await flush(); }
        await fling({ from: 0, to: 15 });
        await act(async () => { wrap().props.onPointerDown(at(1)); wrap().props.onPointerUp(at(1)); });
        const price = view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === 'chart-readout')[0]!;
        expect(price.findAll(n => n.type === 'span' && n.children.includes('2025/12/29'))).toHaveLength(1);
    });
});

describe('碰到圖表但沒有往較舊的方向移：之後什麼都不會觸發載入', () => {
    const touches: [string, () => Promise<void>][] = [
        ['從圖表上捲動頁面', pageScroll],
        ['往較新的方向拖', async () => { await pan({ from: 9, to: 89 }); await lift(); }],
    ];
    const laters: [string, () => Promise<void>][] = [
        ['鎖定再解鎖', async () => { const { show } = stubDocument('visible'); await unmount(); await render(); await touch(); await show('hidden'); await show('visible'); }],
        ['回前景重抓', async () => { await touch(); await refresh(); }],
        ['加一個根數夠的指標', async () => { await touch(); await act(async () => { ma(5, 20, 30); }); }],
    ];
    let touch: () => Promise<void>;
    it.each(touches.flatMap(([a, t]) => laters.map(([b, l]) => [a, b, t, l] as const)))('%s，然後%s', async (_a, _b, t, later) => {
        touch = t;
        await render();
        await later();
        await flush();
        expect(m.range().from).toBeLessThan(15); // 左緣附近，只差使用者沒有往左移
        expect(m.post).not.toHaveBeenCalled();
    });

    it('圖變寬（全螢幕、價格軸變窄）多露出左邊：不載入；之後真的往左移才載入', async () => {
        await render();
        await pageScroll();
        m.view.width = 640;
        await fling({ from: -40, to: 82 });
        await flush();
        expect(m.post).not.toHaveBeenCalled();
        await pan({ from: -45, to: 77 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('第一段還在查時碰到圖表：資料出現後不載入', async () => {
        const settle = holdRefresh();
        await render();
        await pageScroll();
        await settle(true);
        await fling({ from: 3, to: 83 }); // 第一次顯示的範圍，程式庫晚一格才通知
        await flush();
        expect(status()).toBe('已載入到 2026/08/26');
        expect(m.post).not.toHaveBeenCalled();
    });

    it('重抓後較早的資料對不上而丟掉，範圍跟著改變：不算使用者移動的', async () => {
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        await pageScroll();
        m.fetchHistory.mockImplementation(async (_c: unknown, _s: string, end: string) => kbars('2026-11-02', end));
        await refresh();
        await fling({ from: -120, to: -60 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });
});

describe('往較新的方向拖的途中換資料：程式造成的範圍改變不算使用者移動的', () => {
    it('重抓完根數沒變：不重設範圍，圖不會被拉回去，也不載入', async () => {
        await render();
        await pan({ from: 7, to: 64 }); // 往較新的方向，左緣還在附近
        const frame = stubFrames();
        const settle = holdRefresh();
        await refresh();
        m.view.sets.length = 0;
        await settle(true);
        await fling({ from: 9, to: 66 }); // 手指繼續移
        await frame();
        expect(m.view.sets).toEqual([]);
        expect(m.range()).toEqual({ from: 9, to: 66 });
        expect(m.post).not.toHaveBeenCalled();
    });

    it('重抓完要重設範圍：下一格才套用，那一次不算；之後真的往左移才載入', async () => {
        await render();
        await pan({ from: 7, to: 64 });
        const frame = stubFrames();
        const settle = holdRefresh();
        vi.setSystemTime(Date.UTC(2026, 11, 25, 3));
        await refresh();
        m.view.sets.length = 0;
        await settle(true);
        expect(m.view.sets).toHaveLength(1);
        const { from } = m.view.sets[0]!;
        await fling({ from: from + 4, to: from + 61 });
        await frame();
        expect(m.range().from).toBe(from); // 套用時往左退了 4 根
        expect(from).toBeLessThan(15);
        expect(m.post).not.toHaveBeenCalled();
        await pan({ from: from - 1, to: from + 56 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it.each([['看得到最新一根', 87], ['看不到最新一根', 60]])('隔天重抓，左邊少一根、右邊多一根（%s）：不載入', async (_t, to) => {
        await render();
        await pan({ from: 7, to });
        await lift();
        vi.setSystemTime(Date.UTC(2026, 11, 25, 3));
        await refresh();
        expect(main().data.at(-1)!.time).toBe(Date.UTC(2026, 11, 25) / 1000);
        expect(m.range().from).toBeLessThan(15);
        expect(m.post).not.toHaveBeenCalled();
    });

    it('即時成交開了新的一根：不載入', async () => {
        await render();
        await pan({ from: 7, to: 60 });
        await lift();
        const count = main().data.length;
        await tick('2026-12-25');
        await flush();
        expect(main().data.length).toBe(count + 1);
        expect(m.range().from).toBe(7);
        expect(m.post).not.toHaveBeenCalled();
    });
});

describe('重抓進行中', () => {
    it.each([['成功', true], ['失敗', false]])('移到左緣先記著，重抓%s後才查一段', async (_t, good) => {
        await render();
        const settle = holdRefresh();
        await refresh();
        await pan({ from: 2, to: 60 });
        await lift();
        await flush();
        expect(m.post).not.toHaveBeenCalled();
        await settle(good);
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('記著的在下一次按下後就不算（改成捲動頁面）', async () => {
        await render();
        const settle = holdRefresh();
        await refresh();
        await pan({ from: 2, to: 60 });
        await lift();
        await pageScroll();
        await settle(true);
        expect(m.post).not.toHaveBeenCalled();
    });

    it.each([['成功', true], ['失敗', false]])('點重試：馬上顯示載入中，重抓%s後只查一次', async (_t, good) => {
        ma(120);
        m.post.mockRejectedValueOnce(new Error('timeout'));
        await render();
        await stay();
        const settle = holdRefresh();
        await refresh();
        expect(status()).toBe('載入失敗，點此重試');
        await act(async () => { retry()!.props.onClick(); });
        expect(status()).toBe('載入更早的資料…');
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
        await settle(good);
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(status()).toBe('已載入到 2026/04/28');
    });

    it('點重試後切到背景：重抓完先不查，回到前面才查', async () => {
        const { show } = stubDocument('visible');
        ma(120);
        m.post.mockRejectedValueOnce(new Error('timeout'));
        await render();
        await stay();
        const settle = holdRefresh();
        await refresh();
        await act(async () => { retry()!.props.onClick(); });
        await show('hidden');
        await settle(true);
        expect(m.post).toHaveBeenCalledTimes(1);
        await show('visible');
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(status()).toBe('已載入到 2026/04/28');
    });

    it('點重試後重抓沒有資料：不會一直停在載入中', async () => {
        ma(120);
        m.post.mockRejectedValueOnce(new Error('timeout'));
        await render();
        await stay();
        let answer!: (v: unknown) => void;
        m.fetchHistory.mockImplementationOnce(() => new Promise(ok => { answer = ok; }));
        await refresh();
        await act(async () => { retry()!.props.onClick(); });
        await act(async () => { answer(kbars('', '', true)); });
        await flush();
        expect(status()).toBe('已載入到 2026/08/26');
    });
});

describe('指標根數不夠時自動載入', () => {
    it('一段接一段（MA200 要兩段），夠了就停', async () => {
        ma(20, 200);
        await render();
        await stay();
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(main().data.length).toBeGreaterThanOrEqual(200);
        const line = m.all.filter(s => s.type === 'Line').at(-1)!;
        expect(line.data.filter(p => 'value' in p).length).toBeGreaterThan(0);
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
    });

    it('打開一陣子後才加 MA120：馬上載入', async () => {
        await render();
        await stay();
        expect(m.post).not.toHaveBeenCalled();
        await act(async () => { ma(120); });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('上市不久：兩段都空就停，寫明已經最早，再捲也不查', async () => {
        ma(120);
        m.post.mockResolvedValue(kbars('', '', true));
        await render();
        await stay();
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(status()).toBe('已載入到 2026/08/26，已經是最早的資料');
        await pan({ from: 0, to: 60 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
    });

    it('一直不夠：到天數上限為止', async () => {
        m.post.mockImplementation(async (_p: string, b: { start: string; end: string }) => kbars(b.start, shiftDate(b.start, 2)));
        ma(500);
        await render();
        for (let i = 0; i < 12; i++) await flush();
        expect(m.post).toHaveBeenCalledTimes(9);
        expect(ranges().at(-1)![0]).toBe('2023-12-25');
        expect(status()).toContain('，已到可載入的上限');
    });

    it('頁面在背景時不載入，回到前面才載入', async () => {
        const { fns, show } = stubDocument('hidden');
        ma(120);
        await render();
        await stay();
        expect(m.post).not.toHaveBeenCalled();
        await show('visible');
        expect(m.post).toHaveBeenCalledTimes(1);
        await unmount();
        expect(fns.size).toBe(0);
    });
});

describe('快速按上一檔／下一檔', () => {
    const other = (code: string) => ({ ...stock, code } as ContractInfo);

    it('經過的商品不自動查較早的資料；停下來的那一檔才查', async () => {
        ma(120);
        for (const code of ['2330', '2317', '2454', '2603']) await render(other(code));
        expect(m.post).not.toHaveBeenCalled();
        await act(async () => { vi.advanceTimersByTime(AUTO_OLDER_DELAY_MS - 200); }); // 前三檔早已超過時間
        expect(m.post).not.toHaveBeenCalled();
        await stay();
        expect(m.post.mock.calls.map(c => (c[1] as { contract: { code: string } }).contract.code)).toEqual(['2603']);
    });

    it('還沒到時間就離開：不查，也不留計時器', async () => {
        ma(120);
        await render();
        await unmount();
        expect(vi.getTimerCount()).toBe(0);
        await stay();
        expect(m.post).not.toHaveBeenCalled();
    });

    it('使用者拖移不必等', async () => {
        ma(120);
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('甲、乙、再回甲，甲的那一段還在路上：只查一次，回來後接上', async () => {
        ma(120);
        await render();
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await stay();
        expect(m.post).toHaveBeenCalledTimes(1);
        await render(other('2317'));
        await render();
        await stay();
        expect(status()).toBe('載入更早的資料…');
        await act(async () => { answer(kbars('2026-04-28', '2026-08-25')); });
        await flush();
        expect(ranges()).toEqual([['2026-04-28', '2026-08-25']]);
        expect(status()).toBe('已載入到 2026/04/28');
        expect(main().data).toHaveLength(kbars('2026-04-28', '2026-12-24').datetime.length / 2);
    });

    it('甲的那一段在乙的時候回來：回到甲直接有，不再查', async () => {
        await render();
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await pan({ from: 0, to: 60 });
        await flush();
        await render(other('2317'));
        await act(async () => { answer(kbars('2026-04-28', '2026-08-25')); });
        await flush();
        await render();
        expect(status()).toBe('已載入到 2026/04/28');
        expect(m.post).toHaveBeenCalledTimes(1);
    });
});

describe('停下來', () => {
    it('失敗：顯示重試鍵，不自動重試（捲動、重抓都不會）；點一下才再查', async () => {
        ma(120);
        m.post.mockRejectedValue(new Error('timeout'));
        await render();
        await stay();
        expect(m.post).toHaveBeenCalledTimes(1);
        expect(status()).toBe('載入失敗，點此重試');
        await pan({ from: 0, to: 60 });
        m.gate = { resumeSeq: 1 };
        await render();
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
        m.post.mockImplementation(async (_p: string, b: { start: string; end: string }) => kbars(b.start, b.end));
        await act(async () => { retry()!.props.onClick(); });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
        expect(status()).toBe('已載入到 2026/04/28');
    });

    it('停下來後過一天剛好到天數上限：點一下改說明到上限，不留著沒反應的重試鍵', async () => {
        ma(500);
        // 每段只有一兩根，一直不夠；最後一段前停下來，隔天上限也往後一天
        m.post.mockImplementation(async (_p: string, b: { start: string; end: string }) => {
            if (m.post.mock.calls.length > 8) throw new Error('timeout');
            return kbars(b.start, shiftDate(b.start, 2));
        });
        await render();
        for (let i = 0; i < 12; i++) await flush();
        expect(status()).toBe('載入失敗，點此重試');
        const from = ranges().at(-2)![0]!;
        vi.setSystemTime(Date.parse(`${from}T03:00:00Z`) + 1095 * 86_400_000);
        await act(async () => { retry()!.props.onClick(); });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(9);
        expect(status()).toContain('，已到可載入的上限');
    });

    it.each([[100, '已用完'], [85, '剩不多']])('流量已用 %i%%：不查並說明', async (percent, text) => {
        ma(120);
        m.percent = percent;
        await render();
        await stay();
        expect(m.post).not.toHaveBeenCalled();
        expect(status()).toContain(text);
        m.percent = 10; // 隔天恢復後點一下
        await act(async () => { retry()!.props.onClick(); });
        await flush();
        expect(m.post).toHaveBeenCalledTimes(1);
    });
});

describe('換商品、離開再回來、重抓', () => {
    it('換商品或週期：晚到的不用，也不會同時有兩個請求', async () => {
        await render();
        let answer!: (v: unknown) => void;
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await pan({ from: 0, to: 60 });
        await flush();
        ma(120);
        await render({ ...stock, code: '2317' } as ContractInfo);
        await stay();
        expect(m.post).toHaveBeenCalledTimes(1); // 新商品也需要，但要等前一個
        const count = main().data.length;
        await act(async () => { answer(kbars('2026-04-28', '2026-08-25')); });
        expect(m.post.mock.calls.length).toBeLessThanOrEqual(2);
        await flush();
        expect(m.post).toHaveBeenCalledTimes(2);
        expect((m.post.mock.calls[1]![1] as { contract: { code: string } }).contract.code).toBe('2317');
        expect(main().data.length).toBeGreaterThan(count);
        // 換到別的週期：進行中的不用
        m.post.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await pan({ from: 0, to: 60 });
        await flush();
        await render({ ...stock, code: '2317' } as ContractInfo, '60m');
        const shown = main().data;
        await act(async () => { answer(kbars('2025-12-29', '2026-04-27')); });
        await flush();
        expect(main().data).toBe(shown);
        expect(status()).toBe('');
    });

    it('離開再回來：沿用較早的日 K，不再查', async () => {
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        const times = main().data.map(b => b.time);
        await unmount();
        ma(120);
        await render();
        expect(main().data.map(b => b.time)).toEqual(times);
        expect(status()).toBe('已載入到 2026/04/28');
        expect(m.post).toHaveBeenCalledTimes(1);
    });

    it('隔天重抓：第一段仍從原來那天起，中間不缺、看到的位置不變', async () => {
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        const from = main().data[0]!.time;
        vi.setSystemTime(Date.UTC(2026, 11, 25, 3));
        m.gate = { resumeSeq: 1 };
        await render();
        await flush();
        expect(m.fetchHistory.mock.calls.at(-1)!.slice(1, 3)).toEqual(['2026-08-26', '2026-12-25']);
        const data = main().data;
        expect(data[0]!.time).toBe(from);
        expect(data.at(-1)!.time).toBe(Math.floor(nowWallClockUtc() / 86400) * 86400);
        for (let i = 1; i < data.length; i++) expect(data[i]!.time - data[i - 1]!.time).toBeLessThanOrEqual(3 * 86400);
    });

    it('第一段的起點和當時不同（只回一部分）：較早的整份不接，避免缺一段或重複', async () => {
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        m.fetchHistory.mockImplementation(async (_c: unknown, _s: string, end: string) => kbars('2026-11-02', end));
        m.gate = { resumeSeq: 1 };
        await render();
        await flush();
        expect(new Date(main().data[0]!.time * 1000).toISOString().slice(0, 10)).toBe('2026-11-02');
    });

    it('即時成交照常更新最後一根', async () => {
        await render();
        await pan({ from: 0, to: 60 });
        await flush();
        const s = main();
        const last = s.data.at(-1)!;
        await act(async () => { for (const fn of [...m.ticks]) fn({ code: '2330', date: '2026-12-24', time: '11:00:00', close: '1100', volume: 1, total_volume: 11, tick_type: 1 }); });
        await flush(40);
        expect(s.update).toHaveBeenLastCalledWith(expect.objectContaining({ time: last.time, close: 1100 }));
    });
});
