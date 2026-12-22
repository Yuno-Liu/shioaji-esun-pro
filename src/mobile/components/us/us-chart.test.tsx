// 美股交易頁的 K 線外框（美股唯讀看盤第 2 期）：週期列、「一般盤｜全時段」（本機紀錄）、日 K 固定一般盤；
// 交給 TradeChart 的 lines 一律是空的（沒有漲跌停、持倉、委託線）。TradeChart 以替身取代（圖表本身見 trade-chart-us.test.tsx）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';

const m = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock('../trade-chart', () => ({
    TradeChart: (p: Record<string, unknown>) => { m.props.push(p); return null; },
}));

import { US_DAILY_REGULAR_NOTE, US_PERIOD_KEY, US_SESSION_KEY, UsChart } from './us-chart';

const apple = { region: 'US', exchange: 'NASDAQ', code: 'AAPL', security_type: 'STK', name: 'Apple', reference: 190, limit_up: 0, limit_down: 0 } as unknown as ContractInfo;
const data = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const last = () => m.props[m.props.length - 1]!;
const button = (label: string) => view!.root.findAll(n => n.type === 'button' && n.children.includes(label))[0]!;
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

async function render(code = 'US:AAPL', contract = apple) {
    await act(async () => { view = create(createElement(UsChart, { code, contract })); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    data.clear();
    m.props.length = 0;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('UsChart', () => {
    it('預設走勢、一般盤；lines 是空的', async () => {
        await render();
        expect(last()).toMatchObject({ code: 'US:AAPL', period: 'line', usExtended: false, lines: [] });
        expect(last().contract).toBe(apple);
    });

    it('切到全時段：存本機、圖表帶 usExtended；重新掛載沿用', async () => {
        await render();
        await act(async () => { button('5分').props.onClick(); });
        await act(async () => { button('全時段').props.onClick(); });
        expect(last()).toMatchObject({ period: '5m', usExtended: true });
        expect(data.get(US_SESSION_KEY)).toBe('ext');
        expect(data.get(US_PERIOD_KEY)).toBe('5m');
        await act(async () => view?.unmount());
        await render();
        expect(last()).toMatchObject({ period: '5m', usExtended: true });
    });

    it('指數：沒有時段切換，固定一般盤（即使本機記著全時段）；週期列照常', async () => {
        data.set(US_SESSION_KEY, 'ext');
        await render('US:IND:COMP', { ...apple, code: 'COMP', security_type: 'IND' } as ContractInfo);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'us-chart-session')).toHaveLength(0);
        await act(async () => { button('5分').props.onClick(); });
        expect(last()).toMatchObject({ code: 'US:IND:COMP', period: '5m', usExtended: false });
    });

    it('日 K 固定一般盤：切換鍵停用並註明；回到分 K 恢復使用者的選擇', async () => {
        data.set(US_SESSION_KEY, 'ext');
        await render();
        await act(async () => { button('日').props.onClick(); });
        expect(last()).toMatchObject({ period: '1D', usExtended: false });
        expect(button('全時段').props.disabled).toBe(true);
        expect(button('一般盤').props['aria-pressed']).toBe(true);
        expect(textOf(view!.root.findByProps({ 'data-testid': 'us-chart' }))).toContain(US_DAILY_REGULAR_NOTE);
        await act(async () => { button('1分').props.onClick(); });
        expect(last()).toMatchObject({ period: '1m', usExtended: true });
        expect(button('全時段').props.disabled).toBe(false);
    });
});
