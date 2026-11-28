// 美股交易頁的 chart 插槽（第 2 期）：合約就緒後預設掛 UsChart（K 線）；呼叫端傳入 chart 時用呼叫端的；
// 合約載入前仍是「載入商品資訊…」。摘要列與圖表以替身取代（各自的測試見 components/us）。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({ contract: undefined as unknown, chartProps: [] as Record<string, unknown>[] }));
vi.mock('../components/us/us-chart', () => ({
    UsChart: (p: Record<string, unknown>) => { m.chartProps.push(p); return createElement('div', { 'data-testid': 'us-chart-stub' }); },
}));
vi.mock('../components/us/us-header', () => ({ UsQuoteHeader: () => null }));
// 第 3 期的 panel 插槽（最佳一檔｜明細與行情狀態）不在這個測試的範圍
vi.mock('../components/us/us-panel', () => ({ UsPanel: () => null }));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: () => m.contract,
    getCachedContract: () => m.contract,
    primeContract: vi.fn(),
}));
vi.mock('../../lib/us/us-contracts', () => ({
    getUsContractRecord: () => undefined,
    loadUsInfo: () => new Promise(() => undefined),
    toUsContractInfo: vi.fn(),
}));
vi.mock('../lib/mobile-store', () => ({ setCurrentCode: vi.fn() }));
vi.mock('../lib/recent-codes', () => ({ recordRecentCode: vi.fn() }));

import { UsTradeView } from './us-trade-view';

const apple = { region: 'US', exchange: 'NASDAQ', code: 'AAPL', security_type: 'STK', name: 'Apple' } as unknown as ContractInfo;
let view: ReactTestRenderer | undefined;
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.contract = undefined;
    m.chartProps.length = 0;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股交易頁：chart 插槽', () => {
    it('合約就緒：預設掛 UsChart（商品鍵與合約）', async () => {
        m.contract = apple;
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL' })); });
        const slot = all('us-trade-chart-slot')[0]!;
        expect(slot.findAll(n => n.props['data-testid'] === 'us-chart-stub')).toHaveLength(1);
        expect(m.chartProps.at(-1)).toEqual({ code: 'US:AAPL', contract: apple });
    });

    it('呼叫端傳入 chart 時用呼叫端的', async () => {
        m.contract = apple;
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL', chart: createElement('i', { 'data-testid': 'custom-chart' }) })); });
        expect(all('custom-chart')).toHaveLength(1);
        expect(m.chartProps).toHaveLength(0);
    });

    it('合約載入前：不掛圖表', async () => {
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL' })); });
        expect(m.chartProps).toHaveLength(0);
        expect(all('us-chart-stub')).toHaveLength(0);
    });
});
