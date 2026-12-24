// 持倉頁的交易狀態：現價與損益每秒最多更新約 4 次；數量、委託、查詢狀態等其他改變立即顯示
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ state: {} as Record<string, unknown>, listeners: new Set<() => void>(), futures: null as unknown }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => m.state,
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
vi.mock('../../lib/risk', () => ({ dailyLossLimitReached: () => false }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ selectedFutures: m.futures }) }));
vi.mock('../components/position-metrics', () => ({ accountKeyOf: (a?: { account_id: string } | null) => a?.account_id ?? '' }));

import { PRICE_REPAINT_MS, usePacedTradingState } from './use-paced-trading-state';

const position = (patch: object = {}) => ({ code: '2330', quantity: 1000, last_price: 100, pnl: 0, ...patch });
async function publish(patch: object) {
    m.state = { ...m.state, ...patch };
    await act(async () => { m.listeners.forEach(l => l()); });
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let root: ReactTestRenderer;
let seen: ReturnType<typeof usePacedTradingState>[] = [];
const last = () => seen.at(-1)!;

beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    m.futures = null;
    m.state = { positions: [position()], trades: [] };
    seen = [];
    function Probe() { seen.push(usePacedTradingState()); return null; }
    await act(async () => { root = create(createElement(Probe)); });
});
afterEach(async () => {
    await act(async () => { root.unmount(); });
    vi.useRealTimers();
});

it('每 50 ms 跳一次價：一秒最多重繪約 4 次，停下後是最後一個價', async () => {
    const before = seen.length;
    for (let i = 1; i <= 20; i++) {
        await publish({ positions: [position({ last_price: 100 + i, pnl: i })] });
        await wait(50);
    }
    expect(seen.length - before).toBeLessThanOrEqual(5);
    expect(seen.length - before).toBeGreaterThanOrEqual(4);
    await wait(PRICE_REPAINT_MS);
    expect(last().positions[0]).toMatchObject({ last_price: 120, pnl: 20 });
});

it('等價格更新的途中數量或委託改變：立即顯示最新的，不等', async () => {
    await publish({ positions: [position({ last_price: 101 })] });
    await publish({ positions: [position({ last_price: 102 })] });
    expect(last().positions[0]!.last_price).toBe(101);
    await publish({ positions: [position({ last_price: 103, quantity: 2000 })] });
    expect(last().positions[0]).toMatchObject({ last_price: 103, quantity: 2000 });
    const trades = [{}];
    await publish({ trades });
    expect(last().trades).toBe(trades);
    const settled = seen.length;
    await wait(1_000);
    expect(seen.length).toBe(settled); // 舊的計時器已取消
});

it('margin 是目前選取的期貨帳戶的', async () => {
    m.futures = { account_id: 'F2' };
    await publish({ funds: [{ account: { account_id: 'F1' }, margin: { equity: 1 } }, { account: { account_id: 'F2' }, margin: { equity: 2 } }] });
    expect(last().margin).toEqual({ equity: 2 });
});
