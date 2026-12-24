// 圖表「週期」面板：週期列的增減（至少一個、最多 12 個）、自訂 1–240 分、起算點、對數座標、恢復預設；壞的存檔回到預設。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    CHART_BUCKET_ANCHOR_KEY, CHART_INTERVAL_CHIPS_KEY, CHART_INTERVALS_KEY, DEFAULT_CHART_FAVORITES,
    getChartBucketAnchor, getChartFavorites, reloadChartIntervalPrefsForTest,
} from '../../lib/chart-interval';
import { CHART_DAY_ONLY_KEY, getChartDayOnly, resetChartDayOnlyForTest } from '../lib/chart-day-only';
import { CHART_LOG_SCALE_KEY, getChartLogScale, resetChartLogScaleForTest } from '../lib/chart-log-scale';
import { ChartPeriodSheet, CUSTOM_MINUTES_ERROR } from './chart-period-sheet';

const storage = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const onPeriodChange = vi.fn();
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const one = (id: string) => byId(id)[0]!;
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const click = (id: string) => act(async () => { one(id).props.onClick(); });
async function add(value: string) {
    await act(async () => { one('chart-period-input').props.onChange({ target: { value } }); });
    await click('chart-period-add');
}
async function render() {
    reloadChartIntervalPrefsForTest();
    resetChartLogScaleForTest();
    await act(async () => { view = create(createElement(ChartPeriodSheet, { open: true, onClose: () => undefined, onPeriodChange })); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    storage.clear();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, v); },
        removeItem: (k: string) => { storage.delete(k); },
    });
    onPeriodChange.mockReset();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    storage.clear();
    reloadChartIntervalPrefsForTest();
    resetChartLogScaleForTest();
    vi.unstubAllGlobals();
});

describe('ChartPeriodSheet', () => {
    it('預設：30 分沒列、起算點與對數都關；點 30 分照分鐘數插入並存檔', async () => {
        await render();
        expect(one('chart-period-30m').props['aria-pressed']).toBe(false);
        expect(one('chart-period-1D').props['aria-pressed']).toBe(true);
        expect(one('chart-bucket-anchor').props['aria-pressed']).toBe(false);
        expect(one('chart-log-scale').props['aria-pressed']).toBe(false);
        await click('chart-period-30m');
        expect(JSON.parse(storage.get(CHART_INTERVALS_KEY)!)).toEqual(['1m', '5m', '15m', '30m', '60m', '1D']);
        expect(onPeriodChange).not.toHaveBeenCalled();
    });

    it('自訂分鐘：1–240 才收，錯誤就地說明；加入後切換；可移除', async () => {
        await render();
        for (const bad of ['', '0', '241', '1.5', 'abc']) {
            await add(bad);
            expect(textOf(one('chart-period-hint'))).toBe(CUSTOM_MINUTES_ERROR);
        }
        expect(getChartFavorites()).toEqual(DEFAULT_CHART_FAVORITES);
        await add('240');
        await add('3');
        expect(getChartFavorites()).toEqual(['1m', '3m', '5m', '15m', '60m', '240m', '1D']);
        expect(onPeriodChange.mock.calls).toEqual([['240m'], ['3m']]);
        expect(one('chart-period-input').props.value).toBe('');
        expect(byId('chart-period-custom').map(textOf)).toEqual(['3分移除', '240分移除']);
        await click('chart-period-remove-3m');
        expect(getChartFavorites()).not.toContain('3m');
    });

    it('至少留一個、最多 12 個', async () => {
        storage.set(CHART_INTERVALS_KEY, '["5m"]');
        await render();
        expect(one('chart-period-5m').props.disabled).toBe(true);
        expect(one('chart-period-5m').props['aria-label']).toBe('5分（至少留一個）');
        for (let n = 2; n <= 13; n++) if (n !== 5) await add(String(n));
        expect(getChartFavorites()).toHaveLength(12);
        expect(one('chart-period-add').props.disabled).toBe(true);
        expect(one('chart-period-1D').props.disabled).toBe(true);
        expect(textOf(one('chart-period-hint'))).toContain('最多 12 個');
    });

    it('起算點、對數座標存檔；恢復預設一起還原，不動桌面工具列直接顯示的個數', async () => {
        storage.set(CHART_INTERVAL_CHIPS_KEY, '3');
        await render();
        await click('chart-bucket-anchor');
        await click('chart-log-scale');
        await add('3');
        expect([storage.get(CHART_BUCKET_ANCHOR_KEY), storage.get(CHART_LOG_SCALE_KEY)]).toEqual(['session', 'true']);
        await click('chart-period-reset');
        expect([getChartBucketAnchor(), getChartLogScale(), getChartFavorites()]).toEqual(['clock', false, DEFAULT_CHART_FAVORITES]);
        expect(storage.get(CHART_INTERVAL_CHIPS_KEY)).toBe('3');
    });

    it('僅日盤：有夜盤的商品才有，預設關；存檔；恢復預設關掉。沒有夜盤的商品不顯示，恢復預設也不動它', async () => {
        resetChartDayOnlyForTest();
        await render();
        expect(byId('chart-day-only')).toHaveLength(0);
        await act(async () => view?.unmount());
        const show = (dayHours: string | null) => act(async () => { view = create(createElement(ChartPeriodSheet, { open: true, onClose: () => undefined, dayHours })); });
        await show('08:45–16:15');
        expect(one('chart-day-only').props['aria-pressed']).toBe(false);
        expect(textOf(view!.root)).toContain('08:45–16:15');
        await click('chart-day-only');
        expect([getChartDayOnly(), storage.get(CHART_DAY_ONLY_KEY), one('chart-day-only').props['aria-pressed']]).toEqual([true, 'true', true]);
        await act(async () => view?.unmount());
        await show(null);
        await click('chart-period-reset');
        expect(getChartDayOnly()).toBe(true);
        await act(async () => view?.unmount());
        await show('08:45–13:45');
        await click('chart-period-reset');
        expect([getChartDayOnly(), storage.has(CHART_DAY_ONLY_KEY)]).toEqual([false, false]);
    });

    it('存檔壞掉：回到預設', async () => {
        storage.set(CHART_INTERVALS_KEY, '{bad');
        storage.set(CHART_BUCKET_ANCHOR_KEY, 'x');
        storage.set(CHART_LOG_SCALE_KEY, '1');
        await render();
        expect([getChartBucketAnchor(), getChartLogScale(), getChartFavorites()]).toEqual(['clock', false, DEFAULT_CHART_FAVORITES]);
    });
});
