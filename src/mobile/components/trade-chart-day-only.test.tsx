// K 線「僅日盤」：歷史、即時成交、日 K（含較早的資料）只用日盤，時間照商品自己的；夜盤成交不入圖但累計量照記，
// 不會一直重抓；說明只有日盤、資料到幾點；最新價標籤在夜盤收起；指標由日盤的 K 棒算；沒有夜盤的商品與走勢不受影響。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ history: vi.fn(), post: vi.fn(), rev: 0, sheet: [] as Record<string, unknown>[], fills: [] as Record<string, unknown>[] }));
vi.mock('lightweight-charts', async () => ({
    ...(await import('../../components/chart-session.test-harness')).lwMock(), TrackingModeExitMode: { OnTouchEnd: 0 },
}));
vi.mock('../../lib/chart-history', () => ({ nextChartHistoryRevision: () => ++m.rev }));
vi.mock('../lib/chart-history-cache', () => ({ fetchMobileChartHistory: m.history }));
vi.mock('../../lib/stream', async original => (await import('../../components/chart-session.test-harness')).streamMock(await original<typeof import('../../lib/stream')>()));
vi.mock('../../lib/shioaji', async original => ({ ...(await original<typeof import('../../lib/shioaji')>()), fetchHealth: async () => ({ status: 'healthy' }) }));
vi.mock('../../lib/api', async original => ({
    ...(await original<typeof import('../../lib/api')>()), apiPost: m.post, apiGet: async () => ({ connections: 1, bytes: 1, limit_bytes: 100, remaining_bytes: 99 }),
}));
vi.mock('../hooks/use-resume-gate', () => ({ useResumeGate: () => ({ resumeSeq: 0 }) }));
vi.mock('../../hooks/use-stream', () => ({ useQuote: () => undefined, useStreamStatus: () => 'live' }));
vi.mock('./chart-fills', () => ({ ChartFills: (p: Record<string, unknown>) => { m.fills.push(p); return null; } }));
vi.mock('./load-chart-period-sheet', () => ({ loadChartPeriodSheet: async () => ({ ChartPeriodSheet: (p: Record<string, unknown>) => { m.sheet.push(p); return null; } }) }));

import { created, emitTick, isoFrom, kbars, T } from '../../components/chart-session.test-harness';
import { resetOlderForTest } from '../lib/chart-daily-older';
import { CHART_DAY_ONLY_KEY, resetChartDayOnlyForTest, setChartDayOnly } from '../lib/chart-day-only';
import { resetHistoryEntriesForTest } from '../lib/chart-history-freshness';
import type { ChartPeriod } from '../lib/chart-ranges';
import { resetIndicatorSettingsForTest, setIndicatorSettings } from '../lib/mobile-indicators';
import { AUTO_OLDER_DELAY_MS, GAP_RELOAD_MIN_MS, TradeChart } from './trade-chart';

const futures = (code: string, over: Partial<ContractInfo> = {}) => ({
    exchange: 'TAIFEX', code, security_type: 'FUT', target_code: null, name: code, limit_up: 200, limit_down: 1, reference: 100, ...over,
}) as unknown as ContractInfo;
const TXF = futures('TXFL6', { root: 'TXF', underlying_kind: 'I' });
const CDF = futures('CDFL6', { root: 'CDF', underlying_kind: 'S' });
const GDF = futures('GDFL6', { root: 'GDF', underlying_kind: 'C' });

interface Bar { time: number; open: number; high: number; low: number; close: number; value?: number }
let view: ReactTestRenderer | undefined;
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : text(c))).join('');
const note = () => byId('chart-day-only-note').map(text).join('');
const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const main = () => created.filter(s => s.kind === 'Candlestick' || s.kind === 'Baseline').at(-1)!;
const drawn = () => (main().setData.mock.calls.at(-1)![0] as Bar[]).filter(b => b.close !== undefined || b.value !== undefined);
const labels = () => drawn().map(b => isoFrom(b.time).slice(5, 16));
const updates = () => main().update.mock.calls.map(c => isoFrom((c[0] as Bar).time).slice(5, 16));
const element = (contract: ContractInfo, period: ChartPeriod) => createElement(TradeChart, { code: contract.code, contract, period, lines: [] });
async function render(contract: ContractInfo, period: ChartPeriod) {
    await act(async () => { view = create(element(contract, period), { createNodeMock: () => ({ clientHeight: 300 }) }); });
    await wait(50);
}
async function trade(contract: ContractInfo, at: string, close: number, total: number) {
    await act(async () => { emitTick({ code: contract.code, date: at.slice(0, 10), time: at.slice(11), close: String(close), volume: 1, total_volume: total }); });
    await wait(150);
}
/** 每 30 分一根：[標籤, 價] */
const sparse = (rows: [string, number][]) => ({
    datetime: rows.map(r => r[0]), Open: rows.map(r => r[1]), High: rows.map(r => r[1]), Low: rows.map(r => r[1]), Close: rows.map(r => r[1]), Volume: rows.map(() => 1), Amount: rows.map(() => 0),
});

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(Date.UTC(2026, 10, 5, 12)); // 台北 11/5（四）20:00
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    m.history.mockReset();
    m.post.mockReset();
    m.sheet.length = m.fills.length = created.length = 0;
    resetHistoryEntriesForTest();
    resetOlderForTest();
    resetIndicatorSettingsForTest();
    resetChartDayOnlyForTest();
    setChartDayOnly(true);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    setChartDayOnly(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('歷史只留日盤，時間照商品自己的', () => {
    it.each([
        // 收盤前後各兩分鐘、夜盤開盤：台指 13:45／15:00、台積電期 13:45／17:25、黃金 16:15／17:25
        ['TXF', TXF, '2026-11-05T13:43', '2026-11-05T15:00', '11-05T13:45', '08:45–13:45', '11/5 13:45'],
        ['CDF', CDF, '2026-11-05T13:43', '2026-11-05T17:25', '11-05T13:45', '08:45–13:45', '11/5 13:45'],
        ['GDF', GDF, '2026-11-05T16:13', '2026-11-05T17:25', '11-05T16:15', '08:45–16:15', '11/5 16:15'],
    ])('%s', async (_name, contract, nearClose, nightOpen, last, hours, until) => {
        m.history.mockResolvedValue(kbars([
            ['2026-11-05T04:58', '2026-11-05T05:00', () => 50],
            ['2026-11-05T08:45', '2026-11-05T08:47', () => 100],
            [nearClose, isoFrom(T(nearClose) + 120), () => 101],
            [nightOpen, isoFrom(T(nightOpen) + 180), () => 150],
        ]));
        await render(contract, '1m');
        expect(labels()).toEqual(['11-05T08:46', '11-05T08:47', isoFrom(T(`2026-${last}`) - 60).slice(5, 16), last]);
        expect(note()).toBe(`只顯示日盤（${hours}），資料到 ${until}；之後的夜盤不在圖上`);
        // 收盤的價格不標成最新價
        expect(main().options).toMatchObject({ lastValueVisible: false, priceLineVisible: false });
        expect(m.fills.at(-1)).toMatchObject({ dayOnly: true });
    });

    it('預設關：日夜盤都畫、沒有說明；切換後照存檔的歷史重畫，不多查', async () => {
        setChartDayOnly(false);
        const answer = kbars([['2026-11-05T13:43', '2026-11-05T13:45', () => 100], ['2026-11-05T15:00', '2026-11-05T15:02', () => 150]]);
        m.history.mockResolvedValue(answer);
        await render(TXF, '1m');
        expect(labels()).toHaveLength(4);
        expect(byId('chart-day-only-note')).toHaveLength(0);
        await act(async () => { setChartDayOnly(true); });
        await wait(50);
        expect(labels()).toEqual(['11-05T13:44', '11-05T13:45']);
        // 沿用同一個 revision（chart-history-cache 直接給上一份回應）
        expect(new Set(m.history.mock.calls.map(c => (c[3] as { revision: number }).revision)).size).toBe(1);
    });

    it('指標只用日盤算', async () => {
        setIndicatorSettings({ version: 1, volume: true, items: [{ id: 'ma2', type: 'sma', params: { period: 2 }, color: 0 }] });
        m.history.mockResolvedValue(kbars([['2026-11-05T04:58', '2026-11-05T05:00', () => 10], ['2026-11-05T08:45', '2026-11-05T08:48', () => 100], ['2026-11-05T15:00', '2026-11-05T15:03', () => 900]]));
        await render(TXF, '1m');
        await wait(600);
        const ma = created.filter(s => s.kind === 'Line').at(-1)!.setData.mock.calls.at(-1)![0] as { value?: number }[];
        expect(ma.map(p => p.value).filter(v => v !== undefined)).toEqual([100, 100]);
    });

    it('這段期間只有夜盤：說明沒有日盤的 K 線，不畫夜盤', async () => {
        vi.setSystemTime(Date.UTC(2026, 10, 8, 2)); // 11/8（日）10:00
        m.history.mockResolvedValue(kbars([['2026-11-07T04:50', '2026-11-07T05:00', () => 150]]));
        await render(TXF, '1m');
        expect(text(view!.root)).toContain('此區間沒有日盤的 K 線');
        expect(note()).toBe('只顯示日盤（08:45–13:45）；之後的夜盤不在圖上');
    });
});

describe('即時成交', () => {
    const today = () => kbars([['2026-11-05T13:40', '2026-11-05T13:45', () => 100]]);

    it('夜盤成交不入圖；累計量照記，隔天開盤不當成漏收而重抓；真的漏收才重抓', async () => {
        m.history.mockResolvedValue(today());
        await render(TXF, '1m');
        expect(note()).toBe('只顯示日盤（08:45–13:45），資料到 11/5 13:45');
        expect(main().options.lastValueVisible).not.toBe(false);
        await trade(TXF, '2026-11-05T20:00:01', 180, 50_000);
        expect(note()).toContain('之後的夜盤不在圖上');
        expect(main().options.lastValueVisible).toBe(false);
        for (let i = 1; i <= 5; i++) {
            await wait(GAP_RELOAD_MIN_MS);
            await trade(TXF, `2026-11-05T20:${10 + i}:00`, 180 + i, 50_000 + i * 700);
        }
        expect(updates()).toEqual([]);
        expect(m.history).toHaveBeenCalledTimes(1);
        await trade(TXF, '2026-11-06T04:59:58', 190, 80_000);
        await trade(TXF, '2026-11-06T08:45:00', 120, 80_001);
        expect(updates()).toEqual(['11-06T08:46']);
        expect(m.history).toHaveBeenCalledTimes(1);
        expect(note()).toBe('只顯示日盤（08:45–13:45），資料到 11/6 08:46');
        expect(main().options.lastValueVisible).toBe(true);
        await wait(GAP_RELOAD_MIN_MS);
        await trade(TXF, '2026-11-06T09:00:00', 121, 90_000);
        expect(m.history).toHaveBeenCalledTimes(2);
    });

    it('收盤那一筆（13:45:00 之後幾秒）算在 13:45 那一根，不另開一根', async () => {
        m.history.mockResolvedValue(today());
        await render(TXF, '1m');
        await trade(TXF, '2026-11-05T13:45:02', 130, 50_000);
        expect(updates()).toEqual(['11-05T13:45']);
        expect((main().update.mock.calls.at(-1)![0] as Bar).close).toBe(130);
        expect(note()).toBe('只顯示日盤（08:45–13:45），資料到 11/5 13:45');
    });

    it('台積電期 17:25、黃金 16:14 的成交照自己的時段', async () => {
        m.history.mockResolvedValue(today());
        await render(CDF, '1m');
        await trade(CDF, '2026-11-05T17:25:01', 130, 50_000);
        expect(updates()).toEqual([]);
        await act(async () => view!.unmount());
        await render(GDF, '1m');
        await trade(GDF, '2026-11-05T16:14:30', 130, 50_000);
        expect(note()).toBe('只顯示日盤（08:45–16:15），資料到 11/5 16:15');
        expect(labels().at(-1)).toBe('11-05T16:15');
    });
});

describe('日 K 由日盤的 1 分 K 重組', () => {
    const DAY: [string, number][] = [['2026-11-05 08:46:00', 100], ['2026-11-05 13:45:00', 104]];
    const NIGHT: [string, number][] = [['2026-11-05 02:00:00', 300], ['2026-11-05 20:00:00', 10]];

    it('開高低收與量都不含夜盤；較早的那一段也是；切換時不必再查', async () => {
        setIndicatorSettings({ version: 1, volume: true, items: [{ id: 'ma9', type: 'sma', params: { period: 9 }, color: 0 }] });
        m.history.mockResolvedValue(sparse([NIGHT[0]!, ...DAY, NIGHT[1]!]));
        m.post.mockImplementation(async (_url: string, body: { end: string }) => (body.end === '2026-09-30'
            ? sparse([['2026-09-30 02:00:00', 500], ['2026-09-30 09:00:00', 90], ['2026-09-30 13:45:00', 92], ['2026-09-30 21:00:00', 5]])
            : sparse([])));
        await render(TXF, '1D');
        expect(drawn()).toEqual([{ time: T('2026-11-05T00:00'), open: 100, high: 104, low: 100, close: 104 }]);
        await wait(AUTO_OLDER_DELAY_MS + 100); // 指標根數不夠：自動載入較早的一段
        const asked = m.post.mock.calls.length;
        expect(asked).toBeGreaterThan(0);
        expect(drawn()[0]).toEqual({ time: T('2026-09-30T00:00'), open: 90, high: 92, low: 90, close: 92 });
        await act(async () => { setChartDayOnly(false); });
        await wait(AUTO_OLDER_DELAY_MS + 100);
        expect(drawn()[0]).toEqual({ time: T('2026-09-30T00:00'), open: 500, high: 500, low: 5, close: 5 });
        expect(m.post).toHaveBeenCalledTimes(asked);
    });
});

describe('不受影響的', () => {
    it('走勢照舊一次畫一個時段；沒有夜盤的股票期貨、股票沒有開關也不過濾', async () => {
        m.history.mockResolvedValue(kbars([['2026-11-05T13:40', '2026-11-05T13:45', () => 100], ['2026-11-05T15:00', '2026-11-05T15:05', () => 150]]));
        await render(TXF, 'line');
        expect(labels()[0]).toBe('11-05T15:01');
        expect(byId('chart-day-only-note')).toHaveLength(0);
        for (const [contract, hours] of [
            [TXF, '08:45–13:45'], [futures('DVFL6', { root: 'DVF', underlying_kind: 'S' }), null],
            [{ ...TXF, code: '2330', security_type: 'STK', exchange: 'TSE', root: undefined } as unknown as ContractInfo, null],
        ] as const) {
            await act(async () => view!.unmount());
            await render(contract, '1m');
            expect(byId('chart-day-only-note')).toHaveLength(hours ? 1 : 0);
            await act(async () => { byId('chart-periods')[0]!.props.onClick(); });
            await wait(50);
            expect(m.sheet.at(-1)!.dayHours).toBe(hours);
        }
    });

    it('設定存在這台裝置', () => {
        const saved = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); }, removeItem: (k: string) => { saved.delete(k); } });
        setChartDayOnly(false);
        setChartDayOnly(true);
        expect(saved.get(CHART_DAY_ONLY_KEY)).toBe('true');
        setChartDayOnly(false);
        expect(saved.size).toBe(0);
    });
});
