// 美股交易頁的 panel 插槽（第 3 期）：預設掛「最佳一檔｜明細」（不再是「明細將於後續版本提供」），呼叫端傳入 panel 時用傳入的；
// 合約未就緒不掛 panel；切換分頁、點一檔格都不會送單或開下單面板（手機規格 S1）。網路層全部以替身取代。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    contract: undefined as unknown,
    fetchSnap: vi.fn(),
    loadHistory: vi.fn(),
    send: {
        placeStockOrder: vi.fn(),
        placeFuturesOrder: vi.fn(),
        cancelOrder: vi.fn(),
        updateOrderPrice: vi.fn(),
        updateOrderQty: vi.fn(),
        submitMobileOrder: vi.fn(),
        openTicket: vi.fn(),
    },
}));
// 美股沒有「我的成交」標記
vi.mock('../components/chart-fills', () => ({ ChartFills: () => null }));
vi.mock('../../hooks/use-stream', () => ({ useQuote: () => undefined }));
vi.mock('../../lib/contracts-cache', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/contracts-cache')>()),
    useContract: () => m.contract,
    getCachedContract: () => m.contract,
    primeContract: () => undefined,
}));
vi.mock('../../lib/us/us-contracts', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-contracts')>()),
    loadUsInfo: () => new Promise(() => undefined),
}));
vi.mock('../../lib/quote-ownership', () => ({ retainQuote: () => () => undefined, retainContractQuotes: () => () => undefined }));
vi.mock('../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
}));
vi.mock('../../lib/us/us-tape', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-tape')>()),
    loadUsTapeHistory: m.loadHistory,
}));
vi.mock('../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => ({ phase: 'regular', date: '2026-11-27', lastPost: '2026-11-26' }) }));
vi.mock('../hooks/use-resume-gate', () => ({ useResumeGate: () => ({ resumeSeq: 0 }) }));
vi.mock('../../lib/shioaji', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/shioaji')>()),
    placeStockOrder: m.send.placeStockOrder,
    placeFuturesOrder: m.send.placeFuturesOrder,
    cancelOrder: m.send.cancelOrder,
    updateOrderPrice: m.send.updateOrderPrice,
    updateOrderQty: m.send.updateOrderQty,
}));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: m.send.submitMobileOrder }));
vi.mock('../lib/mobile-store', async importOriginal => ({
    ...(await importOriginal<typeof import('../lib/mobile-store')>()),
    openTicket: m.send.openTicket,
    setCurrentCode: () => undefined,
}));

import { UsTradeView } from './us-trade-view';

const apple = { code: 'AAPL', name: 'Apple', exchange: 'NASDAQ', security_type: 'STK', region: 'US', target_code: null } as unknown as ContractInfo;
const data = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
async function settle() {
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 2)); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    data.clear();
    m.contract = apple;
    m.fetchSnap.mockReset().mockResolvedValue(null);
    m.loadHistory.mockReset().mockResolvedValue([]);
    Object.values(m.send).forEach(f => f.mockReset());
});
afterEach(async () => {
    for (const [k, f] of Object.entries(m.send)) expect(f, `S1：${k}`).not.toHaveBeenCalled();
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股交易頁 panel 插槽', () => {
    it('預設掛「最佳一檔｜明細」；切到明細、點一檔格都不送單、不開下單面板', async () => {
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL' })); });
        await settle();
        const slot = byId('us-trade-panel-slot')[0]!;
        expect(slot.findAll(n => n.props['data-testid'] === 'us-panel' && typeof n.type === 'string')).toHaveLength(1);
        expect(text(slot)).not.toContain('明細將於後續版本提供');
        // 一檔格沒有任何點擊處理（不可點價）
        for (const n of byId('us-best-quote')[0]!.findAll(x => typeof x.type === 'string')) {
            expect(n.props.onClick).toBeUndefined();
            expect(n.type).not.toBe('button');
        }
        await act(async () => { byId('us-panel-ticks')[0]!.props.onClick(); });
        await settle();
        expect(byId('us-tick-list')).toHaveLength(1);
        expect(m.loadHistory).toHaveBeenCalledWith(apple, 50, 'Tick');
        // 美股頁仍然沒有任何買賣鍵
        for (const id of ['trade-buy', 'trade-sell']) expect(byId(id)).toHaveLength(0);
    });

    it('呼叫端傳入 panel 時用傳入的內容；合約未就緒時不掛 panel', async () => {
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL', panel: createElement('p', { 'data-testid': 'custom-panel' }) })); });
        expect(byId('custom-panel')).toHaveLength(1);
        expect(byId('us-panel')).toHaveLength(0);
        await act(async () => view!.unmount());

        m.contract = undefined;
        await act(async () => { view = create(createElement(UsTradeView, { code: 'US:AAPL' })); });
        expect(byId('us-panel')).toHaveLength(0);
    });
});
