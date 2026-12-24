// 分價（components/ticks-panel.tsx 的切換、components/volume-profile.tsx 的畫面）：打開才下載、只送一次、每秒最多重繪一次、
// 隱藏不重繪、和當日總量核對、日期跟著圖表、失敗與重試、唯讀。逐筆下載與即時成交以替身取代，不連線。
import { createElement, Profiler } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { HistoryTicks } from '../../lib/types/tick';

const m = vi.hoisted(() => ({
    fetch: vi.fn(),
    listeners: new Set<(t: unknown) => void>(),
    snapshotListeners: new Set<() => void>(),
    snapshot: undefined as unknown,
    quote: undefined as unknown,
    old: false,
    retained: 0,
    list: [] as Array<{ active: boolean }>,
    load: null as null | (() => Promise<unknown>),
    quota: 'left' as 'left' | 'used',
}));
vi.mock('../../lib/shioaji', () => ({ fetchHistoryTicks: m.fetch }));
vi.mock('../../lib/api', () => ({ apiGet: async () => ({ connections: 1, bytes: m.quota === 'used' ? 100 : 1, limit_bytes: 100, remaining_bytes: m.quota === 'used' ? 0 : 99 }) }));
vi.mock('../../lib/stream', () => ({
    onAnyTick: (fn: (t: unknown) => void) => { m.listeners.add(fn); return () => { m.listeners.delete(fn); }; },
    getQuote: () => m.quote,
}));
vi.mock('../../lib/quote-ownership', () => ({ retainQuote: () => { m.retained++; return () => { m.retained--; }; } }));
vi.mock('../../lib/book-continuity', () => ({ isOldFrame: () => m.old, subscribeFeeds: () => () => undefined }));
vi.mock('../../lib/market-snapshot-store', () => ({
    getMarketSnapshot: () => m.snapshot,
    subscribeMarketSnapshots: (l: () => void) => { m.snapshotListeners.add(l); return () => { m.snapshotListeners.delete(l); }; },
}));
vi.mock('./tick-list', () => ({ TickList: (p: { active: boolean }) => { m.list.push(p); return null; } }));
vi.mock('./load-volume-profile', () => ({ loadVolumeProfile: () => (m.load ? m.load() : import('./volume-profile')) }));

import ticks2330 from '../lib/__fixtures__/ticks-2330-20261224.json';
import { clearChartDay, setChartDay } from '../lib/chart-day';
import { FLOW_GAP_REFETCH_MIN_MS, FLOW_RETRY_MIN_MS, resetLineFlowForTest, retainLineFlow } from '../lib/line-flow';
import { resetTicksViewForTest, TicksPanel } from './ticks-panel';
import { PROFILE_REPAINT_MS, SHORT_SETTLE_MS } from './volume-profile';

const DAY = '2026-12-24';
const contract = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', reference: 2090 } as unknown as ContractInfo;

const history = (rows: readonly (readonly (string | number)[])[], day = DAY): HistoryTicks => ({
    datetime: rows.map(r => `${day}T${r[0]}`),
    close: rows.map(r => Number(r[1])),
    volume: rows.map(r => Number(r[2])),
    tick_type: rows.map(r => Number(r[3])),
    bid_price: [], bid_volume: [], ask_price: [], ask_volume: [],
});
const snapshot = (total: number, close = 2120, datetime = `${DAY}T14:30:00`) => ({ code: '2330', datetime, close, change_price: 30, change_rate: 1.4, total_volume: total });

function emit(time: string, close: number, volume: number, type: number, total: number) {
    const t = { code: '2330', date: DAY.replaceAll('-', '/'), time, close: String(close), volume, total_volume: total, tick_type: type };
    m.quote = { tick: t };
    for (const fn of [...m.listeners]) fn(t);
}

let view: ReactTestRenderer | undefined;
let commits = 0;
const el = (active = true, c = contract) => createElement(Profiler, { id: 'p', onRender: () => { commits++; } }, createElement(TicksPanel, { code: c.code, contract: c, active }));
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const all = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const one = (id: string) => { const f = all(id); expect(f, id).toHaveLength(1); return f[0]!; };
const rows = () => all('volume-profile-row').map(text);
const rowOf = (price: string) => rows().find(r => r.startsWith(price))!;
const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

async function open() {
    await act(async () => { view = create(el()); });
    await act(async () => { one('ticks-view-profile').props.onClick(); });
    // 延遲載入的模組（真的 import）
    await act(async () => { await import('./volume-profile'); });
    await settle();
    await settle();
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 12, 0, 0) }); // 台北 12/24 20:00
    resetLineFlowForTest();
    resetTicksViewForTest();
    m.fetch.mockReset().mockResolvedValue(history(ticks2330.rows));
    m.listeners.clear();
    m.snapshot = snapshot(13_537);
    m.quote = undefined;
    m.old = false;
    m.retained = 0;
    m.list = [];
    m.load = null;
    m.quota = 'left';
    setChartDay('2330', DAY);
});
afterEach(async () => {
    await act(async () => { view?.unmount(); });
    view = undefined;
    clearChartDay('2330');
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('明細｜分價', () => {
    it('打開分價才載入與下載；切換時逐筆明細隱藏；選擇在本次使用期間沿用', async () => {
        const load = vi.fn(() => import('./volume-profile'));
        m.load = load;
        await act(async () => { view = create(el()); });
        await settle(5000);
        expect(load).not.toHaveBeenCalled();
        expect(m.fetch).not.toHaveBeenCalled();
        expect(m.list.at(-1)!.active).toBe(true);
        await act(async () => { one('ticks-view-profile').props.onClick(); });
        await settle();
        expect(load).toHaveBeenCalledTimes(1);
        expect(m.list.at(-1)!.active).toBe(false);
        await act(async () => { view!.unmount(); });
        await act(async () => { view = create(el(false)); });
        expect(all('volume-profile')).toHaveLength(0);
        await act(async () => { view!.update(el(true)); });
        await settle();
        expect(one('ticks-view-profile').props['aria-pressed']).toBe(true);
        expect(rows()).toHaveLength(10);
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it.each([['權證', { code: '030392', security_type: 'WRT' }], ['期貨', { code: 'TXFR1', security_type: 'FUT' }], ['選擇權', { code: 'TXO', security_type: 'OPT' }], ['美股', { code: 'AAPL', region: 'US' }]])('%s：沒有切換鍵，只有逐筆明細（就算剛才選了分價）', async (_, over) => {
        await open();
        const other = { ...contract, ...over } as ContractInfo;
        await act(async () => { view!.unmount(); });
        m.fetch.mockClear();
        await act(async () => { view = create(el(true, other)); });
        expect(all('ticks-view-profile')).toHaveLength(0);
        expect(m.list.at(-1)!.active).toBe(true);
        expect(m.fetch).not.toHaveBeenCalled();
    });

    it('程式載入失敗：說明並可重試', async () => {
        const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        m.load = vi.fn().mockRejectedValueOnce(new Error('404')).mockImplementation(() => import('./volume-profile'));
        await act(async () => { view = create(el()); });
        vi.resetModules();
        const fresh = await import('./ticks-panel');
        const Panel = fresh.TicksPanel;
        await act(async () => { view!.unmount(); view = create(createElement(Panel, { code: '2330', contract, active: true })); });
        await act(async () => { one('ticks-view-profile').props.onClick(); });
        await settle();
        expect(text(one('volume-profile-load-error'))).toContain('載入失敗');
        await act(async () => { one('volume-profile-load-error-retry').props.onClick(); });
        await settle();
        expect(all('volume-profile-load-error')).toHaveLength(0);
        quiet.mockRestore();
    });
});

describe('分價量表', () => {
    it('真實資料：價格由高到低，寫出日期、資料時間、總量與內外盤；標示現價、最大量、均價；和總量相符', async () => {
        await open();
        expect(rows().map(r => r.slice(0, 5))).toEqual(['2,140', '2,135', '2,130', '2,125', '2,120', '2,115', '2,110', '2,105', '2,100', '2,095']);
        expect(rowOf('2,120')).toBe('2,1203,990 張29.5%外 1,404內 897現價最大量');
        expect(rowOf('2,115')).toContain('均價');
        expect(text(one('volume-profile-day'))).toBe('12/24（四）資料到 14:30:00');
        expect(text(one('volume-profile-total'))).toBe('合計 13,537 張和當日總量相符');
        expect(text(one('volume-profile-sides'))).toContain('不分內外 2,814 張');
        expect(all('volume-profile-grouped')).toHaveLength(0);
        await settle(SHORT_SETTLE_MS + 1000);
        expect(all('volume-profile-missing')).toHaveLength(0);
        expect(m.fetch).toHaveBeenCalledTimes(1);
        expect(m.fetch).toHaveBeenCalledWith(contract, DAY);
    });

    it('列不能點：清單裡沒有任何按鈕、連結或點擊處理', async () => {
        await open();
        const list = view!.root.findByType('ul');
        expect(list.findAll(n => n.type === 'button' || n.type === 'a' || typeof n.props.onClick === 'function' || typeof n.props.onPointerDown === 'function')).toHaveLength(0);
    });

    it('走勢副圖已下載過：打開分價不再送請求', async () => {
        const flow = retainLineFlow(contract, DAY, () => undefined);
        await settle();
        await open();
        expect(rows()).toHaveLength(10);
        expect(m.fetch).toHaveBeenCalledTimes(1);
        flow.release();
    });

    it('價位很多：合併並寫出每列幾檔', async () => {
        m.fetch.mockResolvedValue(history(Array.from({ length: 100 }, (_, i) => [`09:01:${String(i % 60).padStart(2, '0')}`, (20 + i * 0.05).toFixed(2), 1, 1])));
        m.snapshot = snapshot(100, 20);
        await open();
        expect(text(one('volume-profile-grouped'))).toBe('價位較多，每列合併 3 檔');
        expect(rows().length).toBeLessThanOrEqual(40);
        expect(rows().at(-1)).toContain('20.00–20.10');
    });

    it('盤中：成交很密也是每秒最多重繪一次；隱藏後不重繪、不佔訂閱，切回來是最新的', async () => {
        vi.setSystemTime(Date.UTC(2026, 11, 24, 2, 0, 0)); // 台北 10:00
        m.snapshot = undefined;
        m.fetch.mockResolvedValue(history([['09:00:05', 2100, 100, 1], ['09:59:00', 2100, 10, 1]]));
        await open();
        expect(text(one('volume-profile-total'))).toContain('還沒有總量可以核對');
        await settle(PROFILE_REPAINT_MS * 2);
        commits = 0;
        await act(async () => {
            for (let i = 1; i <= 50; i++) {
                emit(`10:00:${String(i).padStart(2, '0')}`, 2105, 1, 2, 110 + i);
                await vi.advanceTimersByTimeAsync(20);
            }
        });
        expect(commits).toBeLessThanOrEqual(2);
        await settle(PROFILE_REPAINT_MS);
        expect(rowOf('2,105')).toContain('內 50現價');
        expect(text(one('volume-profile-total'))).toBe('合計 160 張和當日總量相符');
        await act(async () => { view!.update(el(false)); });
        expect(m.retained).toBe(0);
        commits = 0;
        emit('10:01:00', 2110, 5, 1, 165);
        await settle(5000);
        expect(commits).toBe(0);
        await act(async () => { view!.update(el(true)); });
        expect(rowOf('2,110')).toContain('5 張');
        expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it('少了成交：差額持續 3 秒才說少幾張；離上次下載夠久會自動重抓一次，之後由使用者重新讀取', async () => {
        m.fetch.mockResolvedValue(history(ticks2330.rows.slice(0, -2)));
        await open();
        expect(all('volume-profile-missing')).toHaveLength(0);
        expect(text(one('volume-profile-total'))).toContain('正在核對總量');
        expect(text(one('volume-profile-total'))).not.toContain('相符');
        await settle(SHORT_SETTLE_MS);
        expect(text(one('volume-profile-missing'))).toContain('資料少了 1,689 張（當日總量 13,537 張）');
        expect(m.fetch).toHaveBeenCalledTimes(1); // 剛下載過，不自動重抓
        await act(async () => { one('volume-profile-reload').props.onClick(); });
        expect(text(one('volume-profile-wait'))).toMatch(/請 \d+ 秒後再試/);
        expect(m.fetch).toHaveBeenCalledTimes(1);
        await settle(FLOW_RETRY_MIN_MS);
        expect(all('volume-profile-wait')).toHaveLength(0);
        m.fetch.mockResolvedValue(history(ticks2330.rows));
        await act(async () => { one('volume-profile-reload').props.onClick(); });
        await settle();
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(all('volume-profile-missing')).toHaveLength(0);
        expect(text(one('volume-profile-total'))).toContain('13,537 張和當日總量相符');
    });

    it('先前留著的資料少了收盤：重新打開時自動重抓；仍然少就不再一直抓', async () => {
        m.fetch.mockResolvedValue(history(ticks2330.rows.slice(0, -2)));
        await open();
        await act(async () => { view!.update(el(false)); });
        await settle(FLOW_GAP_REFETCH_MIN_MS);
        await act(async () => { view!.update(el(true)); });
        await settle(SHORT_SETTLE_MS);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        await settle(FLOW_GAP_REFETCH_MIN_MS * 3);
        expect(m.fetch).toHaveBeenCalledTimes(2);
        expect(text(one('volume-profile-missing'))).toContain('資料少了 1,689 張');
    });

    it('重新讀取失敗：保留之前的資料並說明', async () => {
        m.fetch.mockResolvedValueOnce(history(ticks2330.rows.slice(0, -2))).mockRejectedValue(new Error('timeout'));
        await open();
        await settle(FLOW_RETRY_MIN_MS);
        await act(async () => { one('volume-profile-reload').props.onClick(); });
        await settle();
        expect(text(one('volume-profile-reload-failed'))).toContain('重新讀取失敗');
        expect(rows()).toHaveLength(10);
    });

    it('不同日期的快照不拿來核對，也不當現價', async () => {
        m.snapshot = snapshot(99_999, 2130, '2026-12-25T09:05:00');
        await open();
        await settle(SHORT_SETTLE_MS);
        expect(text(one('volume-profile-total'))).toContain('還沒有總量可以核對');
        expect(rowOf('2,130')).not.toContain('現價');
        expect(rowOf('2,120')).toContain('最後成交');
    });

    it('週末：顯示圖表那一天並註明；圖表還不知道日期時不下載', async () => {
        vi.setSystemTime(Date.UTC(2026, 11, 26, 4, 0, 0));
        clearChartDay('2330');
        await open();
        expect(one('volume-profile-loading')).toBeTruthy();
        expect(m.fetch).not.toHaveBeenCalled();
        await act(async () => { setChartDay('2330', DAY); });
        await settle();
        expect(text(one('volume-profile-day'))).toContain('12/24（四）最近一個交易日');
        // 圖表換到新的交易日：跟著換，不混在一起
        m.fetch.mockResolvedValue(history([['09:00:05', 2200, 7, 1]], '2026-12-28'));
        await act(async () => { setChartDay('2330', '2026-12-28'); });
        await settle();
        expect(m.fetch).toHaveBeenLastCalledWith(contract, '2026-12-28');
        expect(rows()).toHaveLength(1);
    });

    it('讀取失敗可重試；流量用完寫原因；沒有成交不顯示 0', async () => {
        m.fetch.mockRejectedValueOnce(new Error('timeout'));
        await open();
        expect(text(one('volume-profile-error'))).toContain('12/24（四）的成交讀取失敗');
        await settle(FLOW_RETRY_MIN_MS);
        m.quota = 'used';
        m.fetch.mockResolvedValue(history([]));
        await act(async () => { one('volume-profile-reload').props.onClick(); });
        await settle();
        expect(text(one('volume-profile-error'))).toContain('流量已用完');
        await settle(61_000);
        m.quota = 'left';
        m.snapshot = undefined;
        await act(async () => { one('volume-profile-reload').props.onClick(); });
        await settle();
        expect(text(one('volume-profile'))).toContain('今日尚無成交');
        expect(all('volume-profile-total')).toHaveLength(0);
    });

    it('交易時間內行情中斷過：提醒要等下一筆才能確認；收盤後不提醒', async () => {
        m.old = true;
        m.quote = { tick: { code: '2330', date: '2026/12/24', time: '13:30:00', close: '2120', total_volume: 13_537 } };
        await open();
        expect(all('volume-profile-broken')).toHaveLength(0);
        vi.setSystemTime(Date.UTC(2026, 11, 24, 3, 0, 0));
        await act(async () => { for (const l of [...m.snapshotListeners]) l(); });
        await settle(PROFILE_REPAINT_MS * 2);
        expect(one('volume-profile-broken')).toBeTruthy();
    });
});
