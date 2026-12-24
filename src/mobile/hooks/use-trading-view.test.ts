// 下單面板與分頁列的交易狀態：持倉隨成交重估時不重繪，會影響檢查與顯示的改變一定重繪
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ state: {} as Record<string, unknown>, listeners: new Set<() => void>(), limit: false }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => m.state,
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
vi.mock('../../lib/risk', () => ({ dailyLossLimitReached: () => m.limit }));

import { useTradingValue } from './use-trading-value';
import { useTradingExceptPrices } from './use-trading-view';

const position = (patch: object = {}) => ({ code: '2330', quantity: 1000, cond: 'Cash', last_price: 100, pnl: 0, ...patch });
async function publish(patch: object) {
    m.state = { ...m.state, ...patch };
    await act(async () => { m.listeners.forEach(l => l()); });
}
let root: ReactTestRenderer;
let renders = 0;
async function mount(hook: () => unknown) {
    renders = 0;
    function Probe() { hook(); renders++; return null; }
    await act(async () => { root = create(createElement(Probe)); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.limit = false;
    m.state = { positions: [position()], trades: [], queries: { orders: { needsReconcile: false } } };
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

it('下單面板：只有現價與損益改變不重繪；數量、條件、委託、查詢狀態改變就重繪', async () => {
    await mount(useTradingExceptPrices);
    await publish({ positions: [position({ last_price: 101, pnl: 1000 })] });
    expect(renders).toBe(1);
    await publish({ positions: [position({ quantity: 2000 })] });
    expect(renders).toBe(2);
    await publish({ positions: [position({ quantity: 2000, reconcileReason: '待確認' })] });
    expect(renders).toBe(3);
    await publish({ positions: [] });
    expect(renders).toBe(4);
    await publish({ trades: [{}] });
    expect(renders).toBe(5);
    await publish({ queries: { orders: { needsReconcile: true } } });
    expect(renders).toBe(6);
});

it('下單面板：損益讓當日虧損上限到達或解除時照樣重繪', async () => {
    await mount(useTradingExceptPrices);
    m.limit = true;
    await publish({ positions: [position({ pnl: -50_000 })] });
    expect(renders).toBe(2);
    await publish({ positions: [position({ pnl: -50_001 })] });
    expect(renders).toBe(2);
    m.limit = false;
    await publish({ positions: [position({ pnl: 0 })] });
    expect(renders).toBe(3);
});

it('分頁列：值沒變就不重繪', async () => {
    await mount(() => useTradingValue(s => s.trades.length));
    await publish({ positions: [position({ last_price: 101 })] });
    expect(renders).toBe(1);
    await publish({ trades: [{}] });
    expect(renders).toBe(2);
});
