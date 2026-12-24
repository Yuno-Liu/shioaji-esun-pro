// 美股交易頁（#/trade/US:AAPL；唯讀看盤，手機規格 S1）：
// - TradePage 依 isUsKey 分流到延遲載入的 UsTradeView；台股 TradeView 不經手：路由不改寫成 #/trade/AAPL、不呼叫台股 fetchSnapshots。
// - 沒有 trade-buy／trade-sell、持倉摘要、未成交連結、五檔；底部固定「美股僅供看盤（手機版不提供美股下單）」。
// - 主價取一般盤（us.regular），不取 tick.close；合約載入後最近查看記 US:AAPL、目前商品 US:AAPL。
// - 合約載入失敗：「找不到商品或載入失敗」＋重試。送單、改單、刪單、開下單面板都不會被呼叫。
import '../../test/server-mode-confirmed';
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    useQuote: vi.fn(),
    useContract: vi.fn(),
    ensureContract: vi.fn(),
    primeContract: vi.fn(),
    loadUsInfo: vi.fn(),
    ensureUsContracts: vi.fn(),
    openTicket: vi.fn(),
    setCurrentCode: vi.fn(),
    navigate: vi.fn(),
    fetchSnapshots: vi.fn(),
    fetchUsSnapshotShared: vi.fn(),
    notify: vi.fn(),
    send: {
        placeStockOrder: vi.fn(),
        placeFuturesOrder: vi.fn(),
        cancelOrder: vi.fn(),
        updateOrderPrice: vi.fn(),
        updateOrderQty: vi.fn(),
        submitMobileOrder: vi.fn(),
    },
}));
vi.mock('../../hooks/use-stream', () => ({ useStreamStatus: () => 'live', useQuote: m.useQuote }));
// 手機的節流行情 hook 沿用上面的 useQuote 假實作（節流與篩選見 hooks/use-paced-quote.test.ts）
vi.mock('../hooks/use-paced-quote', async importOriginal => {
    const { useQuote } = await import('../../hooks/use-stream');
    return { ...await importOriginal<typeof import('../hooks/use-paced-quote')>(), usePacedQuote: useQuote, useTickQuote: (code: string) => useQuote(code, { narrow: true }) };
});
vi.mock('../../lib/contracts-cache', () => ({
    useContract: m.useContract,
    ensureContract: m.ensureContract,
    getCachedContract: (code: string) => m.useContract(code),
    primeContract: m.primeContract,
}));
vi.mock('../../lib/us/us-contracts', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-contracts')>()),
    loadUsInfo: m.loadUsInfo,
    ensureUsContracts: m.ensureUsContracts,
    getUsContractRecord: () => undefined,
}));
vi.mock('../lib/mobile-store', async importOriginal => ({
    ...(await importOriginal<typeof import('../lib/mobile-store')>()),
    openTicket: m.openTicket,
    setCurrentCode: m.setCurrentCode,
}));
vi.mock('../lib/hash-router', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/hash-router')>()), navigate: m.navigate }));
vi.mock('../../lib/shioaji', () => ({
    fetchSnapshots: m.fetchSnapshots,
    placeStockOrder: m.send.placeStockOrder,
    placeFuturesOrder: m.send.placeFuturesOrder,
    cancelOrder: m.send.cancelOrder,
    updateOrderPrice: m.send.updateOrderPrice,
    updateOrderQty: m.send.updateOrderQty,
}));
vi.mock('../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchUsSnapshotShared,
}));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: m.send.submitMobileOrder }));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../lib/watchlist-context', () => ({ useOptionalMobileWatchlist: () => null }));
vi.mock('../../lib/product-search', () => ({ searchProducts: vi.fn(async () => []) }));
vi.mock('../components/trade-chart', () => ({ TradeChart: () => null }));
vi.mock('../components/tick-list', () => ({ TickList: () => null }));
vi.mock('../../lib/trading-state', () => ({ useTradingState: () => ({ trades: [], positions: [] }) }));

import { TradeSwitchSheet } from '../components/trade-switch-sheet';
import { UNSUPPORTED_PRODUCT_TEXT } from '../lib/mobile-store';
import { RECENT_CODES_KEY } from '../lib/recent-codes';
import { TradePage } from './trade-page';
import { US_TRADE_NOTICE } from './us-trade-view';

const apple = {
    code: 'AAPL', name: 'Apple', security_type: 'STK', exchange: 'NASDAQ', target_code: null, region: 'US',
    reference: 0, limit_up: 0, limit_down: 0, us_reference: '190', reference_date: '2026-11-23',
} as unknown as ContractInfo;

const data = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
async function settleUntil(pred: () => boolean, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
        await act(async () => {
            await vi.dynamicImportSettled();
            await new Promise(resolve => setTimeout(resolve, 10));
        });
    }
}
async function render(code: string) {
    await act(async () => { view = create(createElement(TradePage, { code })); });
    await settleUntil(() => all('page-trade').length > 0 || all('us-trade-load-error').length > 0);
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    data.clear();
    m.useQuote.mockReset().mockReturnValue({
        tick: {
            code: 'AAPL', date: '', time: '', open: '189', high: '192', low: '188', close: '193.50', volume: 1, total_volume: 1200, tick_type: 0,
            us: { session: 'Regular', regular: '191.25', regularChg: '1.25', regularPct: '0.66', extClose: '', extHigh: '', extLow: '' },
        },
    });
    m.useContract.mockReset().mockImplementation((code: string | null) => (code === 'US:AAPL' ? apple : undefined));
    m.ensureContract.mockReset().mockResolvedValue(apple);
    m.primeContract.mockReset();
    m.loadUsInfo.mockReset().mockRejectedValue(new Error('not mocked'));
    m.ensureUsContracts.mockReset().mockResolvedValue(undefined);
    m.fetchSnapshots.mockReset().mockResolvedValue([]);
    m.fetchUsSnapshotShared.mockReset().mockResolvedValue(null);
    m.openTicket.mockReset();
    m.setCurrentCode.mockReset();
    m.navigate.mockReset();
    m.notify.mockReset();
    Object.values(m.send).forEach(f => f.mockReset());
});
afterEach(async () => {
    for (const [k, f] of Object.entries(m.send)) expect(f, `S1：${k}`).not.toHaveBeenCalled();
    expect(m.openTicket).not.toHaveBeenCalled();
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股交易頁', () => {
    it('分流到美股頁：不改寫成 #/trade/AAPL、不走台股快照；沒有買進／賣出；底部固定說明', async () => {
        await render('US:AAPL');
        expect(view!.root.findAll(n => n.props['data-region'] === 'US' && typeof n.type === 'string')).toHaveLength(1);
        expect(m.navigate).not.toHaveBeenCalled();
        expect(m.fetchSnapshots).not.toHaveBeenCalled();
        // 合約已在快取：不再查商品資訊，也不下載整份美股清單
        expect(m.loadUsInfo).not.toHaveBeenCalled();
        expect(m.ensureUsContracts).not.toHaveBeenCalled();
        expect(m.useQuote).toHaveBeenCalledWith('US:AAPL', { narrow: true });
        for (const id of ['trade-buy', 'trade-sell', 'trade-summary', 'trade-working-link', 'trade-info', 'trade-stats']) expect(all(id), id).toHaveLength(0);
        expect(textOf(all('us-trade-notice')[0]!)).toContain(US_TRADE_NOTICE);
        expect(US_TRADE_NOTICE).toBe('美股僅供看盤（手機版不提供美股下單）');
        expect(textOf(all('trade-switch')[0]!)).toContain('AAPL Apple');
        expect(textOf(all('us-trade-exchange')[0]!)).toBe('NASDAQ');
        expect(all('us-trade-chart-slot')).toHaveLength(1);
        expect(all('us-trade-panel-slot')).toHaveLength(1);
    });

    it('美股指數（US:IND:COMP）：唯讀頁標「美股指數」；沒有最佳一檔／明細；最近查看記 IND，和個股 US:COMP 分開', async () => {
        const comp = { ...apple, code: 'COMP', name: 'NASDAQ Composite', security_type: 'IND', reference: 24000, us_reference: undefined } as unknown as ContractInfo;
        m.useContract.mockImplementation((code: string | null) => (code === 'US:IND:COMP' ? comp : undefined));
        m.useQuote.mockReturnValue({ index: { code: 'US:IND:COMP', date: '2026-11-24', time: '10:00:00', reference: '24000', open: '24010', high: '24100', low: '23990', close: '24063.38' } });
        await render('US:IND:COMP');
        const page = all('page-trade')[0]!;
        expect(textOf(page)).toContain('美股指數');
        expect(textOf(all('trade-switch')[0]!)).toContain('COMP NASDAQ Composite');
        expect(textOf(all('us-trade-last')[0]!)).toBe('24,063.38');
        expect(all('us-trade-panel-slot')[0]!.children).toHaveLength(0);
        for (const id of ['trade-buy', 'trade-sell', 'trade-summary']) expect(all(id), id).toHaveLength(0);
        expect(textOf(all('us-trade-notice')[0]!)).toContain(US_TRADE_NOTICE);
        expect(m.setCurrentCode).toHaveBeenCalledWith('US:IND:COMP');
        expect(m.navigate).not.toHaveBeenCalled();
        expect(JSON.parse(data.get(RECENT_CODES_KEY)!)).toEqual([{ code: 'US:IND:COMP', name: 'NASDAQ Composite', securityType: 'IND' }]);
    });

    it('指數合約不在快取：以 US:IND:COMP 查指數，不查同代碼個股', async () => {
        m.useContract.mockReturnValue(undefined);
        await render('US:IND:COMP');
        expect(m.ensureContract).toHaveBeenCalledWith('US:IND:COMP');
        expect(m.loadUsInfo).not.toHaveBeenCalled();
    });

    it('主價取一般盤 us.regular（不取 tick.close）；美股快照以合約抓', async () => {
        await render('US:AAPL');
        expect(textOf(all('us-trade-last')[0]!)).toBe('191.25');
        expect(textOf(all('us-trade-change')[0]!)).toBe('▲1.25 (+0.66%)');
        expect(m.fetchUsSnapshotShared).toHaveBeenCalled();
        expect(m.fetchUsSnapshotShared.mock.calls[0]![0]).toMatchObject({ code: 'AAPL', exchange: 'NASDAQ' });
    });

    it('最近查看與目前商品記 US:AAPL', async () => {
        await render('US:AAPL');
        expect(m.setCurrentCode).toHaveBeenCalledWith('US:AAPL');
        expect(JSON.parse(data.get(RECENT_CODES_KEY)!)).toEqual([{ code: 'US:AAPL', name: 'Apple', securityType: 'STK' }]);
    });

    it('合約載入失敗：「找不到商品或載入失敗」＋重試', async () => {
        m.useContract.mockReturnValue(undefined);
        m.loadUsInfo.mockRejectedValue(new Error('404'));
        await render('US:ZZZZ');
        await settleUntil(() => all('us-trade-retry').length > 0);
        expect(textOf(view!.root.findAll(n => n.props['data-testid'] === 'us-trade-chart-slot')[0]!)).toContain('找不到商品或載入失敗：ZZZZ');
        await act(async () => { all('us-trade-retry')[0]!.props.onClick(); });
        expect(m.loadUsInfo).toHaveBeenCalledTimes(2);
        expect(m.loadUsInfo).toHaveBeenLastCalledWith('ZZZZ');
        expect(m.ensureUsContracts).not.toHaveBeenCalled();
        expect(data.get(RECENT_CODES_KEY)).toBeUndefined();
    });

    it('切換面板選到白名單外的鍵（US:AMPX+）：不導覽（不會開到上一次的商品）、收起面板、發通知；合法的鍵照常導覽', async () => {
        await render('US:AAPL');
        await act(async () => { all('trade-switch')[0]!.props.onClick(); });
        const sheet = () => view!.root.findByType(TradeSwitchSheet);
        expect(sheet().props.open).toBe(true);
        await act(async () => { sheet().props.onSelect('US:AMPX+'); });
        expect(m.navigate).not.toHaveBeenCalled();
        expect(sheet().props.open).toBe(false);
        await settleUntil(() => m.notify.mock.calls.length > 0, 2000);
        expect(m.notify).toHaveBeenCalledTimes(1);
        expect(m.notify.mock.calls[0]![0]).toMatchObject({ kind: 'info', body: UNSUPPORTED_PRODUCT_TEXT });
        await act(async () => { sheet().props.onSelect('US:TSLA'); });
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: 'US:TSLA' }, { replace: true });
    });

    it('台股路由照舊走台股頁（有買進／賣出）', async () => {
        const tw = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 1000, limit_up: 1100, limit_down: 900, day_trade: 'Yes' } as unknown as ContractInfo;
        m.useContract.mockReturnValue(tw);
        m.ensureContract.mockResolvedValue(tw);
        m.useQuote.mockReturnValue({ tick: { code: '2330', close: '1005', price_chg: '5', total_volume: 1 } });
        await render('2330');
        expect(view!.root.findAll(n => n.props['data-region'] === 'US')).toHaveLength(0);
        expect(all('trade-buy')).toHaveLength(1);
        expect(all('trade-sell')).toHaveLength(1);
    });
});
