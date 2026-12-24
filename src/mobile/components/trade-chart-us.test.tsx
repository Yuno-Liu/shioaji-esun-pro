// 交易圖表的美股分支（美股唯讀看盤第 2 期；lib/chart-market.ts 轉接）。lightweight-charts 以假物件替代，
// 即時成交走真的 us-quotes 逐筆通知（recordUsTick）；歷史以替身取代（快取與美股 kbars 另見 chart-history-cache-us.test.ts）。
// - 歷史：美股查詢區間與 usExtended 旗標；新鮮度鍵分一般盤／含盤前盤後。
// - 即時成交：09:30:00 歸 09:31；收盤競價（AfterHours 16:00:01）歸 16:00；零股只加量；一般盤圖不收盤後成交；不走 onAnyTick。
// - 手機規格 S1：沒有選價列、沒有全螢幕買賣鍵、不呼叫 openTicket 與任何送單函式。
// - UsHistoryUnavailable：「這個伺服器版本沒有美股歷史行情」，沒有「重新載入」。
// - 含盤前盤後但伺服器只有一般盤：併入記憶體的盤前盤後 K 棒並註明。
// - 走勢基準線：該交易日的參考價；沒有時中性色，參考價晚到再補。
// 時間以 Date.UTC 建立：2026-11 是 EST（UTC−5）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => {
    const allSeries: Array<{
        setData: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
        applyOptions: ReturnType<typeof vi.fn>;
    }> = [];
    const state = { paneMax: 0 };
    const series = () => {
        const s = {
            setData: vi.fn(),
            update: vi.fn(),
            applyOptions: vi.fn(),
            createPriceLine: vi.fn(() => ({ applyOptions: vi.fn() })),
            removePriceLine: vi.fn(),
            priceToCoordinate: vi.fn((p: number) => 300 - p),
            coordinateToPrice: vi.fn((y: number) => 300 - y),
            priceScale: vi.fn(() => ({ applyOptions: vi.fn() })),
            dataByIndex: vi.fn(() => null),
        };
        allSeries.push(s);
        return s;
    };
    const timeScale = {
        subscribeVisibleLogicalRangeChange: vi.fn(),
        subscribeSizeChange: vi.fn(),
        fitContent: vi.fn(),
        setVisibleLogicalRange: vi.fn(),
        getVisibleLogicalRange: vi.fn(() => ({ from: 0, to: 10 })),
        coordinateToLogical: vi.fn((x: number) => x / 20),
        logicalToCoordinate: vi.fn((l: number) => l * 20),
        width: vi.fn(() => 300),
    };
    const paneObjs = [0, 1, 2, 3].map(i => ({ setHeight: vi.fn(), getHeight: vi.fn((): number => (i === 0 ? 200 : 96)), setStretchFactor: vi.fn() }));
    const chart = {
        addSeries: vi.fn((type: unknown, _options?: unknown, pane?: number) => {
            if (pane && pane > state.paneMax) state.paneMax = pane;
            return series();
        }),
        removeSeries: vi.fn(),
        panes: vi.fn(() => paneObjs.slice(0, state.paneMax + 1)),
        removePane: vi.fn(),
        priceScale: vi.fn(() => ({ applyOptions: vi.fn() })),
        timeScale: vi.fn(() => timeScale),
        subscribeCrosshairMove: vi.fn(),
        setCrosshairPosition: vi.fn(),
        clearCrosshairPosition: vi.fn(),
        remove: vi.fn(),
    };
    return {
        chart,
        state,
        allSeries,
        createChart: vi.fn(() => chart),
        fetchChartHistory: vi.fn(),
        openTicket: vi.fn(),
        openOrderAction: vi.fn(),
        rev: 100,
        tickListeners: new Set<(tk: unknown) => void>(),
        usResets: new Set<() => void>(),
        epoch: 1,
        /** useQuote().index（指數） */
        index: undefined as unknown,
        send: { placeStockOrder: vi.fn(), placeFuturesOrder: vi.fn(), cancelOrder: vi.fn(), updateOrderPrice: vi.fn(), updateOrderQty: vi.fn(), fetchKbars: vi.fn() },
    };
});

vi.mock('lightweight-charts', () => ({
    BaselineSeries: 'Baseline',
    CandlestickSeries: 'Candlestick',
    HistogramSeries: 'Histogram',
    LineSeries: 'Line',
    ColorType: { Solid: 'solid' },
    CrosshairMode: { Normal: 0 },
    LineStyle: { Solid: 0, Dotted: 1, Dashed: 2 },
    PriceScaleMode: { Normal: 0, Logarithmic: 1 },
    TrackingModeExitMode: { OnTouchEnd: 0 },
    createChart: m.createChart,
}));
vi.mock('../../lib/chart-history', () => ({ nextChartHistoryRevision: () => ++m.rev }));
vi.mock('../lib/chart-history-cache', () => ({ fetchMobileChartHistory: m.fetchChartHistory }));
vi.mock('../../lib/stream', () => ({
    onAnyTick: (fn: (tk: unknown) => void) => { m.tickListeners.add(fn); return () => { m.tickListeners.delete(fn); }; },
    onUsTickStreamReset: (fn: () => void) => { m.usResets.add(fn); return () => { m.usResets.delete(fn); }; },
    streamConnectionEpoch: () => m.epoch,
}));
vi.mock('../hooks/use-resume-gate', () => ({ useResumeGate: () => ({ resumeSeq: 0 }) }));
vi.mock('../../hooks/use-stream', () => ({ useQuote: (code: string | null) => (code && m.index ? { index: m.index } : undefined), useStreamStatus: () => 'live' }));
vi.mock('../../lib/theme-store', () => ({
    useThemeSettings: () => ({}),
    themeKey: () => 'dark-tw',
    getChartColors: () => ({ up: '#f00', upVol: '#f008', down: '#0f0', downVol: '#0f08', text: '#888', grid: '#111', crosshair: '#36f', border: '#222', labelBg: '#000' }),
}));
vi.mock('../lib/mobile-store', () => ({ openTicket: m.openTicket, openOrderAction: m.openOrderAction }));
// 「我的成交」標記（葉節點）另見 chart-fills.test.tsx
vi.mock('./chart-fills', () => ({ ChartFills: () => { throw new Error('美股沒有成交標記'); } }));
vi.mock('../motion/haptics', () => ({ haptic: vi.fn() }));
vi.mock('../../lib/shioaji', async importOriginal => ({ ...(await importOriginal<typeof import('../../lib/shioaji')>()), ...m.send, fetchHealth: async () => ({ status: 'healthy' }) }));

import { UsHistoryUnavailable } from '../../lib/us/us-history';
import { noteUsReference, recordUsTick, resetUsQuotesForTest, type UsTickMeta } from '../../lib/us/us-quotes';
import { getHistoryEntry, resetHistoryEntriesForTest } from '../lib/chart-history-freshness';
import { US_HISTORY_UNAVAILABLE_TEXT, usChartQueryRange } from '../lib/chart-market';
import { resetIndicatorSettingsForTest } from '../lib/mobile-indicators';
import { resetMobileDeviceSettingsForTest, setMobileDeviceSettings } from '../lib/mobile-device-settings';
import { LONG_PRESS_MS, TradeChart } from './trade-chart';

const apple = {
    region: 'US', exchange: 'NASDAQ', code: 'AAPL', security_type: 'STK', target_code: null, name: 'Apple', currency: 'USD',
    limit_up: 0, limit_down: 0, reference: 190, day_trade: '', update_date: '', category: '',
    margin_trading_balance: 0, short_selling_balance: 0, us_reference: '190', reference_date: '2026-11-23',
} as ContractInfo;
const EMPTY = { datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] };
/** 2026-11-24 美東 09:31–09:33 的 1 分 K（紐約牆鐘，usCandlesToKbars 的形狀） */
const KB = {
    datetime: ['2026-11-24T09:31:00', '2026-11-24T09:32:00', '2026-11-24T09:33:00'],
    Open: [190, 191, 192], High: [191, 192, 193], Low: [189, 190, 191], Close: [191, 192, 193], Volume: [10, 20, 30], Amount: [0, 0, 0],
};

/** 牆鐘當 UTC 編碼的秒數 */
const wall = (y: number, mo: number, d: number, h: number, mi: number) => Date.UTC(y, mo - 1, d, h, mi, 0) / 1000;
const storage = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const nodeMock = () => ({ clientHeight: 300, getBoundingClientRect: () => ({ top: 0, left: 0 }) });
const tick = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
const byTestId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const textOf = (node: ReactTestInstance | string): string => (typeof node === 'string' ? node : node.children.map(ch => textOf(ch as ReactTestInstance | string)).join(''));
const mainSeries = () => m.allSeries[0]!;
const wrap = () => view!.root.findByProps({ 'data-testid': 'trade-chart' });
const ptr = (x: number, y: number) => ({ pointerType: 'touch', button: 0, clientX: x, clientY: y });

function meta(over: Partial<UsTickMeta> & { ts: number }): UsTickMeta {
    return { key: 'US:AAPL', price: '100', session: 'Regular', volume: 10, ...over };
}
async function emit(over: Partial<UsTickMeta> & { ts: number }) {
    await act(async () => { recordUsTick(meta(over)); });
    await tick(150);
}
async function render(period: 'line' | '1m' | '5m' | '1D', usExtended = false, contract: ContractInfo = apple) {
    await act(async () => {
        view = create(createElement(TradeChart, { code: 'US:AAPL', contract, period, lines: [], usExtended }), { createNodeMock: nodeMock });
    });
    await tick(50);
}
/** 每個時間最後一次 update 的值 */
function lastUpdates(s: { update: ReturnType<typeof vi.fn> }): Map<number, Record<string, number>> {
    const out = new Map<number, Record<string, number>>();
    for (const [p] of s.update.mock.calls as [Record<string, number>][]) out.set(p.time!, p);
    return out;
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    storage.clear();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
    });
    m.fetchChartHistory.mockReset().mockResolvedValue(KB);
    m.createChart.mockClear();
    m.chart.addSeries.mockClear();
    m.state.paneMax = 0;
    m.allSeries.length = 0;
    m.rev = 100;
    m.tickListeners.clear();
    m.usResets.clear();
    m.epoch = 1;
    m.index = undefined;
    m.openTicket.mockReset();
    m.openOrderAction.mockReset();
    Object.values(m.send).forEach(f => f.mockReset());
    resetIndicatorSettingsForTest();
    resetMobileDeviceSettingsForTest();
    resetHistoryEntriesForTest();
    resetUsQuotesForTest();
});
afterEach(async () => {
    // 手機規格 S1：任何路徑都不得送出、修改或取消委託，也不開下單面板
    for (const [k, f] of Object.entries(m.send)) expect(f, `S1：${k}`).not.toHaveBeenCalled();
    expect(m.openTicket).not.toHaveBeenCalled();
    expect(m.openOrderAction).not.toHaveBeenCalled();
    await act(async () => view?.unmount());
    view = undefined;
    resetUsQuotesForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('TradeChart：美股', () => {
    it('歷史：美股查詢區間＋usExtended；新鮮度鍵分一般盤／含盤前盤後；不訂閱 onAnyTick', async () => {
        await render('5m', true);
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(1);
        const [contract, start, end, opts] = m.fetchChartHistory.mock.calls[0]!;
        expect(contract).toMatchObject({ code: 'AAPL', region: 'US' });
        expect({ start, end }).toEqual(usChartQueryRange('5m'));
        expect(opts).toEqual({ timeoutMs: 30_000, revision: 101, usExtended: true });
        expect(getHistoryEntry('US:AAPL', '5m', true)).toMatchObject({ revision: 101, failed: false });
        expect(getHistoryEntry('US:AAPL', '5m')).toBeUndefined();
        expect(m.tickListeners.size).toBe(0);

        // 切回一般盤：重建並以一般盤查詢（不沿用含盤前盤後的那份）
        await act(async () => {
            view!.update(createElement(TradeChart, { code: 'US:AAPL', contract: apple, period: '5m', lines: [], usExtended: false }));
        });
        await tick(50);
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(2);
        expect(m.fetchChartHistory.mock.calls[1]![3]).toEqual({ timeoutMs: 30_000, revision: 102, usExtended: false });
        expect(getHistoryEntry('US:AAPL', '5m')).toMatchObject({ revision: 102 });
    });

    it('新鮮度：一般盤載過再切含盤前盤後，以新 revision 查詢並記在 |ext 鍵（不沿用一般盤的紀錄）', async () => {
        await render('5m', false);
        expect(m.fetchChartHistory.mock.calls[0]![3]).toEqual({ timeoutMs: 30_000, revision: 101, usExtended: false });
        expect(getHistoryEntry('US:AAPL', '5m')).toMatchObject({ revision: 101 });

        await act(async () => {
            view!.update(createElement(TradeChart, { code: 'US:AAPL', contract: apple, period: '5m', lines: [], usExtended: true }));
        });
        await tick(50);
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(2);
        expect(m.fetchChartHistory.mock.calls[1]![3]).toEqual({ timeoutMs: 30_000, revision: 102, usExtended: true });
        expect(getHistoryEntry('US:AAPL', '5m', true)).toMatchObject({ revision: 102, failed: false });
        expect(getHistoryEntry('US:AAPL', '5m')).toMatchObject({ revision: 101 });
    });

    it('新鮮度：含盤前盤後 60 秒內重建沿用同一個 revision（只讀快取，不另取新 revision）', async () => {
        await render('5m', true);
        expect(m.fetchChartHistory.mock.calls[0]![3]).toEqual({ timeoutMs: 30_000, revision: 101, usExtended: true });
        await act(async () => view?.unmount());
        await render('5m', true);
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(2);
        expect(m.fetchChartHistory.mock.calls[1]![3]).toEqual({ timeoutMs: 30_000, revision: 101, usExtended: true });
        expect(m.rev).toBe(101);
    });

    it('即時成交：09:30:00 歸 09:31、零股只加量、收盤競價歸 16:00、一般盤圖不收盤後成交', async () => {
        m.fetchChartHistory.mockResolvedValue(EMPTY);
        await render('1m');
        expect(textOf(view!.root)).toContain('此區間沒有 K 線資料');
        // 09:30:00 EST ＝ 14:30:00Z
        await emit({ ts: Date.UTC(2026, 10, 24, 14, 30, 0), price: '100', volume: 10, totalVolume: 10 });
        // 零股（updatesLast=false、oddLot）：價 120 不動高低收，只加量
        await emit({ ts: Date.UTC(2026, 10, 24, 14, 30, 20), price: '120', volume: 5, totalVolume: 15, updatesLast: false, oddLot: true });
        // 15:58:30 → 15:59（累計量沒有漏，不補抓）
        await emit({ ts: Date.UTC(2026, 10, 24, 20, 58, 30), price: '101', volume: 2, totalVolume: 17 });
        // 收盤競價 16:00:01（SDK 標 AfterHours）→ 16:00，不是 16:01
        await emit({ ts: Date.UTC(2026, 10, 24, 21, 0, 1), session: 'AfterHours', price: '102', volume: 5000, totalVolume: 5017 });
        // 收盤競價時段的零股（AfterHours、oddLot）：只加量
        await emit({ ts: Date.UTC(2026, 10, 24, 21, 0, 5), session: 'AfterHours', price: '150', volume: 3, totalVolume: 5020, updatesLast: false, oddLot: true });
        // 16:05 盤後成交：一般盤圖不收
        await emit({ ts: Date.UTC(2026, 10, 24, 21, 5, 0), session: 'AfterHours', price: '103', volume: 1, totalVolume: 5021 });

        const main = lastUpdates(mainSeries());
        expect([...main.keys()]).toEqual([wall(2026, 11, 24, 9, 31), wall(2026, 11, 24, 15, 59), wall(2026, 11, 24, 16, 0)]);
        expect(main.get(wall(2026, 11, 24, 9, 31))).toMatchObject({ open: 100, high: 100, low: 100, close: 100 });
        expect(main.get(wall(2026, 11, 24, 15, 59))).toMatchObject({ open: 101, close: 101 });
        expect(main.get(wall(2026, 11, 24, 16, 0))).toMatchObject({ open: 102, high: 102, low: 102, close: 102 });
        const vol = lastUpdates(m.allSeries[1]!);
        expect(vol.get(wall(2026, 11, 24, 9, 31))).toMatchObject({ value: 15 });
        expect(vol.get(wall(2026, 11, 24, 16, 0))).toMatchObject({ value: 5003 });
        // 沒有因斷層補抓（累計量沒漏）、不走 onAnyTick
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(1);
        expect(m.tickListeners.size).toBe(0);
    });

    it('只加量的成交開新的一根時借前一根收盤；同一分鐘第一筆算價的成交改用它的價格', async () => {
        m.fetchChartHistory.mockResolvedValue(EMPTY);
        await render('1m');
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 10), price: '100', volume: 1, totalVolume: 1 });
        // 10:01:10 的零股：新的一根（10:02）先借 100
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 1, 10), price: '130', volume: 4, totalVolume: 5, updatesLast: false, oddLot: true });
        expect(lastUpdates(mainSeries()).get(wall(2026, 11, 24, 10, 2))).toMatchObject({ open: 100, high: 100, low: 100, close: 100 });
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 1, 20), price: '98', volume: 2, totalVolume: 7 });
        expect(lastUpdates(mainSeries()).get(wall(2026, 11, 24, 10, 2))).toMatchObject({ open: 98, high: 98, low: 98, close: 98 });
        expect(lastUpdates(m.allSeries[1]!).get(wall(2026, 11, 24, 10, 2))).toMatchObject({ value: 6 });
    });

    it('即時量取累計量的差：沒送來的零股補回、重複不重覆加、載入後與串流重連後第一筆只算自己的量', async () => {
        m.fetchChartHistory.mockResolvedValue(EMPTY);
        await render('1m');
        const vol = () => lastUpdates(m.allSeries[1]!).get(wall(2026, 11, 24, 10, 1))!.value;
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 1), volume: 10, totalVolume: 800_000 });
        expect(vol()).toBe(10);
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 5), volume: 10, totalVolume: 800_130 });
        expect(vol()).toBe(140);
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 5), volume: 10, totalVolume: 800_130 });
        expect(vol()).toBe(140);
        await act(async () => { for (const fn of m.usResets) fn(); });
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 20), volume: 5, totalVolume: 900_000 });
        expect(vol()).toBe(145);
        expect(m.fetchChartHistory).toHaveBeenCalledTimes(1);
    });

    it('手機規格 S1：長按選價設定開著也沒有選價列；全螢幕沒有買進／賣出', async () => {
        setMobileDeviceSettings({ chartPricePick: true });
        await render('1m');
        await act(async () => { wrap().props.onPointerDown(ptr(20, 100)); });
        await tick(LONG_PRESS_MS + 10);
        await act(async () => { wrap().props.onPointerUp(ptr(20, 100)); });
        expect(byTestId('chart-pick')).toHaveLength(0);
        expect(byTestId('chart-order-label')).toHaveLength(0);
        // 工具列提示不提長按選價
        expect(textOf(view!.root)).not.toContain('長按選價');
        await act(async () => { byTestId('chart-fs-enter')[0]!.props.onClick(); });
        expect(byTestId('chart-fs-bar')).toHaveLength(1);
        expect(byTestId('chart-fs-buy')).toHaveLength(0);
        expect(byTestId('chart-fs-sell')).toHaveLength(0);
    });

    it('UsHistoryUnavailable：顯示「這個伺服器版本沒有美股歷史行情」，沒有「重新載入」', async () => {
        m.fetchChartHistory.mockRejectedValue(new UsHistoryUnavailable());
        await render('5m');
        expect(textOf(byTestId('chart-us-unavailable')[0]!)).toBe(US_HISTORY_UNAVAILABLE_TEXT);
        expect(US_HISTORY_UNAVAILABLE_TEXT).toBe('這個伺服器版本沒有美股歷史行情');
        expect(view!.root.findAll(n => n.type === 'button' && n.children.includes('重新載入'))).toHaveLength(0);
        expect(getHistoryEntry('US:AAPL', '5m')).toMatchObject({ failed: true });
    });

    it('UsHistoryUnavailable：有即時成交後說明還在（圖上只有即時成交），沒有「重新載入」', async () => {
        m.fetchChartHistory.mockRejectedValue(new UsHistoryUnavailable());
        await render('5m');
        await emit({ ts: Date.UTC(2026, 10, 24, 14, 34, 0) });
        expect(byTestId('chart-us-unavailable')).toHaveLength(0);
        expect(textOf(byTestId('chart-gap-note')[0]!)).toBe(US_HISTORY_UNAVAILABLE_TEXT);
        expect(byTestId('chart-gap-retry')).toHaveLength(0);
    });

    it('其他失敗照舊「歷史資料載入失敗」＋重新載入', async () => {
        m.fetchChartHistory.mockRejectedValue(new Error('timeout'));
        await render('5m');
        expect(byTestId('chart-us-unavailable')).toHaveLength(0);
        expect(textOf(view!.root)).toContain('歷史資料載入失敗');
    });

    it('走勢基準線：取該時段交易日適用的參考價（合約檔 2026-11-23 收盤 → 11-24 適用）', async () => {
        await render('line');
        const base = mainSeries().applyOptions.mock.calls.map(c => c[0] as { baseValue?: { price: number }; topLineColor?: string }).filter(o => o.baseValue);
        expect(base.at(-1)).toMatchObject({ baseValue: { type: 'price', price: 190 }, topLineColor: '#f00' });
    });

    it('走勢沒有參考價時中性色、不畫基準；快照晚到記下參考價後，下一筆成交時補上', async () => {
        const noRef = { ...apple, us_reference: undefined, reference_date: undefined, reference: 0 } as ContractInfo;
        await render('line', false, noRef);
        const created = m.chart.addSeries.mock.calls[0]![1] as { baseValue: { price: number }; topLineColor: string; bottomLineColor: string };
        expect(created.baseValue.price).toBe(0);
        expect(created.topLineColor).toBe('#888');
        expect(created.bottomLineColor).toBe('#888');
        expect(mainSeries().applyOptions.mock.calls.some(c => (c[0] as { baseValue?: { price: number } }).baseValue?.price)).toBe(false);
        noteUsReference('US:AAPL', '2026-11-24', 191.5);
        // 10:00 EST ＝ 15:00Z
        await emit({ ts: Date.UTC(2026, 10, 24, 15, 0, 0), price: '192', volume: 1, totalVolume: 61 });
        const base = mainSeries().applyOptions.mock.calls.map(c => c[0] as { baseValue?: { price: number } }).filter(o => o.baseValue);
        expect(base.at(-1)).toMatchObject({ baseValue: { type: 'price', price: 191.5 }, topLineColor: '#f00', bottomLineColor: '#0f0' });
    });
});

describe('美股指數（US:IND:COMP）', () => {
    const comp = { ...apple, code: 'COMP', security_type: 'IND', name: 'NASDAQ Composite', reference: 100, us_reference: undefined, reference_date: undefined } as ContractInfo;
    const quote = (time: string, close: string, date = '2026-11-24') => ({ code: 'US:IND:COMP', exchange: 'NASDAQ', date, time, reference: '188', open: '190', high: '195', low: '189', close });
    const draw = async (period: 'line' | '5m') => {
        const el = () => createElement(TradeChart, { code: 'US:IND:COMP', contract: comp, period, lines: [] });
        await act(async () => { if (view) view.update(el()); else view = create(el(), { createNodeMock: nodeMock }); });
        await tick(150);
    };

    it('5 分 K：即時報價落在歷史的分桶；不訂閱同代碼個股的逐筆；沒有成交量圖以外的下單入口', async () => {
        await draw('5m');
        expect(m.fetchChartHistory.mock.calls[0]![0]).toBe(comp);
        await act(async () => { recordUsTick(meta({ key: 'US:COMP', ts: Date.UTC(2026, 10, 24, 14, 34, 0), price: '12' })); });
        await tick(150);
        expect(mainSeries().update).not.toHaveBeenCalled();
        m.index = quote('09:34:10', '196');
        await draw('5m');
        expect(lastUpdates(mainSeries()).get(wall(2026, 11, 24, 9, 35))).toMatchObject({ close: 196, high: 196 });
        await act(async () => { byTestId('chart-fs-enter')[0]!.props.onClick(); });
        expect(byTestId('chart-fs-buy')).toHaveLength(0);
    });

    it('盤外送來的報價不入圖', async () => {
        await draw('5m');
        for (const q of [quote('08:00:00', '300', '2026-11-25'), quote('17:15:00', '300')]) {
            m.index = q;
            await draw('5m');
        }
        expect(mainSeries().update).not.toHaveBeenCalled();
        // 收盤那幾秒歸 16:00（離上一根很遠：補抓歷史後以 setData 一起畫）
        m.index = quote('16:00:02', '197');
        await draw('5m');
        expect((mainSeries().setData.mock.calls.at(-1)![0] as { time: number; close: number }[]).at(-1)).toMatchObject({ time: wall(2026, 11, 24, 16, 0), close: 197 });
    });

    it('走勢基準線取即時報價自帶的參考價（同一天）', async () => {
        m.index = quote('09:34:10', '196');
        await draw('line');
        const base = mainSeries().applyOptions.mock.calls.map(c => c[0] as { baseValue?: { price: number } }).filter(o => o.baseValue);
        expect(base.at(-1)).toMatchObject({ baseValue: { price: 188 } });
    });
});
