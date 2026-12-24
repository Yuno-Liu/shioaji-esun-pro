// 自選清單的美股列（唯讀看盤，手機規格 S1）：
// - 列以連動鍵識別：data-code="US:AAPL"、行情探針 useQuote('US:AAPL')；畫面顯示 AAPL＋「美」。
// - 主價取一般盤（tick.us.regular），不取 tick.close（含盤前盤後的成交價）。
// - 沒有快速下單鍵（同寬佔位）、長按面板沒有買進／賣出、迷你走勢照台股列（可見才讀，見 watchlist-page.test.tsx）。
// - 移除、上移、握把（鍵盤）、多選刪除都以連動鍵呼叫 removeSymbol('US:AAPL')、reorderSymbol('US:AAPL', '2330')。
// - 每個測試結束時確認送單、改單、刪單、開下單面板都沒有被呼叫。
import { createElement, useSyncExternalStore } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Item = { contract: Record<string, unknown> };
const m = vi.hoisted(() => ({
    navigate: vi.fn(),
    notify: vi.fn(),
    openTicket: vi.fn(),
    openOrderAction: vi.fn(),
    state: {} as Record<string, unknown>,
    listeners: new Set<() => void>(),
    quotes: new Map<string, unknown>(),
    useQuoteCalls: [] as (string | null)[],
    placeStockOrder: vi.fn(),
    placeFuturesOrder: vi.fn(),
    cancelOrder: vi.fn(),
    updateOrderPrice: vi.fn(),
    updateOrderQty: vi.fn(),
    requestOrderConfirm: vi.fn(),
    fetchKbars: vi.fn(),
    fetchSnapshots: vi.fn(async () => []),
    searchProducts: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('../../hooks/use-stream', () => ({
    useQuote: (code: string | null) => {
        m.useQuoteCalls.push(code);
        return code ? m.quotes.get(code) : undefined;
    },
}));
vi.mock('../../hooks/use-watchlist', () => ({
    useWatchlist: () => useSyncExternalStore(
        l => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
        () => m.state,
    ),
}));
// 手機的節流行情 hook 沿用上面的 useQuote 假實作（節流與篩選見 hooks/use-paced-quote.test.ts）
vi.mock('../hooks/use-paced-quote', async importOriginal => {
    const { useQuote } = await import('../../hooks/use-stream');
    return { ...await importOriginal<typeof import('../hooks/use-paced-quote')>(), usePacedQuote: useQuote, useTickQuote: (code: string) => useQuote(code, { narrow: true }) };
});
vi.mock('../../lib/product-search', () => ({ searchProducts: m.searchProducts }));
vi.mock('../lib/hash-router', () => ({ navigate: m.navigate }));
vi.mock('../lib/mobile-store', async importOriginal => ({
    ...(await importOriginal<typeof import('../lib/mobile-store')>()),
    openTicket: m.openTicket,
    openOrderAction: m.openOrderAction,
}));
vi.mock('../../lib/stream', () => ({ ensureStream: () => undefined, getQuote: () => undefined, subscribeQuoteStore: () => () => undefined }));
vi.mock('../../lib/quote-ownership', () => ({ retainContractQuotes: () => () => undefined }));
vi.mock('../../lib/shioaji', () => ({
    fetchScanner: vi.fn(async () => []),
    fetchKbars: m.fetchKbars,
    fetchSnapshots: m.fetchSnapshots,
    resolveContract: vi.fn(),
    placeStockOrder: m.placeStockOrder,
    placeFuturesOrder: m.placeFuturesOrder,
    cancelOrder: m.cancelOrder,
    updateOrderPrice: m.updateOrderPrice,
    updateOrderQty: m.updateOrderQty,
}));
vi.mock('../../lib/order-confirm', () => ({ requestOrderConfirm: m.requestOrderConfirm }));
vi.mock('../../lib/api', () => ({ apiGet: vi.fn(async () => ({ code: [] })) }));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../motion/haptics', () => ({ haptic: vi.fn(() => false) }));

import { BottomSheet } from '../components/bottom-sheet';
import { resetMultiSelectForTest } from '../components/watch-edit-controls';
import { UNSUPPORTED_PRODUCT_TEXT } from '../lib/mobile-store';
import { resetPunishedCodesForTest } from '../lib/regulatory-punish';
import { resetWatchPrefsForTest, setWatchSparklineEnabled } from '../lib/watch-prefs';
import { WatchlistProvider } from '../lib/watchlist-context';
import { resetWatchlistSegmentForTest, WatchlistPage } from './watchlist-page';

const ORDER_FNS = ['placeStockOrder', 'placeFuturesOrder', 'cancelOrder', 'updateOrderPrice', 'updateOrderQty', 'requestOrderConfirm', 'openTicket', 'openOrderAction'] as const;

const tw = (code: string, name: string) => ({ code, name, reference: 100, security_type: 'STK', exchange: 'TSE', target_code: null });
const us = (code: string, name: string, extra: Record<string, unknown> = {}) => ({
    code, name, reference: 0, limit_up: 0, limit_down: 0, security_type: 'STK', exchange: 'NASDAQ', target_code: null, region: 'US', us_reference: '190', ...extra,
});
const ITEMS: Item[] = [{ contract: tw('2330', '台積電') }, { contract: us('AAPL', 'Apple') }, { contract: tw('2317', '鴻海') }];
const LISTS = [{ id: 'a', name: '主要', contracts: [] }];

const setWl = (patch: Record<string, unknown>) => {
    m.state = { ...m.state, ...patch };
    m.listeners.forEach(l => l());
};
const items = () => m.state.items as Item[];
const key = (c: Record<string, unknown>) => (c.region === 'US' ? `US:${c.security_type === 'IND' ? 'IND:' : ''}${c.code as string}` : (c.code as string));
const removeSymbol = vi.fn(async (k: string) => { setWl({ items: items().filter(i => key(i.contract) !== k) }); });
const reorderSymbol = vi.fn();
const addSymbol = vi.fn(async () => undefined);

let view: ReactTestRenderer | undefined;
async function render() {
    await act(async () => { view = create(createElement(WatchlistProvider, null, createElement(WatchlistPage)), { createNodeMock: () => ({}) }); });
}
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => {
    const found = all(id);
    if (found.length !== 1) throw new Error(`${id}: ${found.length}`);
    return found[0]!;
};
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const rowItem = (code: string) => view!.root.find(n => n.type === 'li' && n.props['data-code'] === code);
const inRow = (code: string, id: string) => rowItem(code).findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const sheet = (testId: string) => view!.root.findAll(n => n.type === BottomSheet && n.props.testId === testId)[0];
const click = async (n: ReactTestInstance) => { await act(async () => { n.props.onClick(); }); };
async function settleUntil(pred: () => boolean, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
        await act(async () => {
            await vi.dynamicImportSettled();
            await new Promise(resolve => setTimeout(resolve, 10));
        });
    }
}
const enterEdit = async () => {
    await click(one('watch-edit'));
    await settleUntil(() => all('watch-multi').length === 1 && all('watch-row-grip').length === items().length);
};

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined); // 沒有 IO：前幾列視為可見（掛載行情探針）
    for (const k of ORDER_FNS) m[k].mockClear();
    m.navigate.mockClear();
    m.notify.mockClear();
    m.fetchKbars.mockReset();
    m.fetchKbars.mockResolvedValue({ datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [], Amount: [] });
    m.quotes.clear();
    m.useQuoteCalls.length = 0;
    removeSymbol.mockClear();
    reorderSymbol.mockClear();
    addSymbol.mockClear();
    m.searchProducts.mockReset().mockResolvedValue([]);
    resetMultiSelectForTest();
    resetWatchlistSegmentForTest();
    resetWatchPrefsForTest();
    resetPunishedCodesForTest();
    m.state = {
        items: ITEMS,
        loading: false,
        structureBusy: false,
        loadError: false,
        retryLoad: vi.fn(),
        addSymbol,
        removeSymbol,
        reorderSymbol,
        serverLists: LISTS,
        activeListId: 'a',
        setActiveList: vi.fn(),
        createList: vi.fn(),
        renameCurrentList: vi.fn(),
        deleteCurrentList: vi.fn(),
    };
});
afterEach(async () => {
    for (const k of ORDER_FNS) expect(m[k], `S1：${k}`).not.toHaveBeenCalled();
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股列', () => {
    it('data-code="US:AAPL"、顯示 AAPL＋「美」；沒有下單鍵（有佔位）；走勢佔位 data-spark="loading"（不可見不讀）；useQuote 收到 US:AAPL', async () => {
        setWatchSparklineEnabled(true);
        await render();
        expect(view!.root.findAll(n => n.type === 'li' && n.props['data-code']).map(n => n.props['data-code'])).toEqual(['2330', 'US:AAPL', '2317']);
        expect(textOf(inRow('US:AAPL', 'watch-code')[0]!)).toBe('AAPL');
        expect(textOf(inRow('US:AAPL', 'watch-market')[0]!)).toBe('美');
        expect(inRow('US:AAPL', 'watch-row-ticket')).toHaveLength(0);
        expect(inRow('US:AAPL', 'watch-row-ticket-spacer')).toHaveLength(1);
        expect(inRow('2330', 'watch-row-ticket')).toHaveLength(1);
        expect(inRow('US:AAPL', 'watch-spark-blank')[0]!.props['data-spark']).toBe('loading');
        expect(inRow('US:AAPL', 'watch-punish')).toHaveLength(0);
        expect(m.useQuoteCalls).toContain('US:AAPL');
        expect(m.useQuoteCalls).not.toContain('AAPL');
        // 沒有成交也沒有快照：只有合約參考價 → 價格欄顯示參考價、漲跌欄「參考價」
        expect(textOf(inRow('US:AAPL', 'watch-price')[0]!)).toBe('190.00');
        expect(textOf(inRow('US:AAPL', 'watch-change')[0]!)).toBe('參考價');
        // 點列：以連動鍵開交易頁
        await click(inRow('US:AAPL', 'watch-row-button')[0]!);
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: 'US:AAPL' });
    });

    it('主價取一般盤（us.regular），不取 tick.close；排序快照不送美股', async () => {
        m.quotes.set('US:AAPL', {
            tick: {
                code: 'AAPL', date: '', time: '', open: '189', high: '192', low: '188', close: '193.50', volume: 1, total_volume: 1200, tick_type: 0,
                us: { session: 'AfterHours', regular: '191.25', regularChg: '1.25', regularPct: '0.66', extClose: '', extHigh: '', extLow: '' },
            },
            index: undefined,
        });
        await render();
        expect(textOf(inRow('US:AAPL', 'watch-price')[0]!)).toBe('191.25');
        expect(textOf(inRow('US:AAPL', 'watch-change')[0]!)).toBe('+1.25 +0.66%');
        for (const [cs] of m.fetchSnapshots.mock.calls as unknown as [{ region?: string }[]][]) expect(cs.some(c => c.region === 'US')).toBe(false);
    });

    it('長按面板沒有買進／賣出；上移呼叫 reorderSymbol("US:AAPL", "2330")；移除確認文字用 AAPL、呼叫 removeSymbol("US:AAPL")', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            await render();
            const btn = inRow('US:AAPL', 'watch-row-button')[0]!;
            await act(async () => { btn.props.onPointerDown({ pointerId: 1, pointerType: 'touch', button: 0, clientX: 10, clientY: 10 }); });
            await act(async () => { vi.advanceTimersByTime(600); });
        } finally {
            vi.useRealTimers();
        }
        expect(sheet('watch-actions')!.props.open).toBe(true);
        expect(sheet('watch-actions')!.props.title).toBe('AAPL Apple');
        expect(all('watch-action-open')).toHaveLength(1);
        expect(all('watch-action-buy')).toHaveLength(0);
        expect(all('watch-action-sell')).toHaveLength(0);
        const up = view!.root.find(n => n.type === 'button' && n.props.children === '上移');
        await click(up);
        expect(reorderSymbol).toHaveBeenCalledWith('US:AAPL', '2330');
        await click(one('watch-remove'));
        expect(textOf(one('watch-remove'))).toBe('確定從自選移除 AAPL');
        await click(one('watch-remove'));
        expect(removeSymbol).toHaveBeenCalledWith('US:AAPL');
    });

    it('編輯模式：握把（鍵盤 ↑）以連動鍵 reorderSymbol；列首「−」移除', async () => {
        await render();
        await enterEdit();
        await act(async () => { inRow('US:AAPL', 'watch-row-grip')[0]!.props.onKeyDown({ key: 'ArrowUp', preventDefault: vi.fn() }); });
        expect(reorderSymbol).toHaveBeenCalledWith('US:AAPL', '2330');
        expect(inRow('US:AAPL', 'watch-more')[0]!.props['aria-label']).toBe('AAPL 更多操作');
        await click(inRow('US:AAPL', 'watch-row-remove')[0]!);
        await click(one('watch-remove'));
        expect(removeSymbol).toHaveBeenCalledWith('US:AAPL');
    });

    it('多選刪除：勾選美股列、確認面板顯示 AAPL，逐檔 removeSymbol("US:AAPL")', async () => {
        await render();
        await enterEdit();
        await click(one('watch-multi'));
        await click(inRow('US:AAPL', 'watch-row-select')[0]!);
        await click(one('watch-multi-delete'));
        expect(one('watch-multi-confirm-list').findAll(n => n.type === 'li').map(textOf)).toEqual(['AAPL Apple']);
        await click(one('watch-multi-confirm-ok'));
        await settleUntil(() => m.notify.mock.calls.length > 0);
        expect(removeSymbol.mock.calls.map(c => c[0])).toEqual(['US:AAPL']);
        expect(items().map(i => key(i.contract))).toEqual(['2330', '2317']);
    });

    it('白名單外的美股鍵（US:AMPX+）：點列、長按面板「開啟」都不導覽（不會開到上一次的商品），改發通知', async () => {
        setWl({ items: [{ contract: tw('2330', '台積電') }, { contract: us('AMPX+', 'Ampx') }] });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            await render();
            await click(inRow('US:AMPX+', 'watch-row-button')[0]!);
            const btn = inRow('US:AMPX+', 'watch-row-button')[0]!;
            await act(async () => { btn.props.onPointerDown({ pointerId: 1, pointerType: 'touch', button: 0, clientX: 10, clientY: 10 }); });
            await act(async () => { vi.advanceTimersByTime(600); });
        } finally {
            vi.useRealTimers();
        }
        await click(view!.root.find(n => n.props.testId === 'watch-action-open' && typeof n.props.onClick === 'function'));
        await settleUntil(() => m.notify.mock.calls.length >= 2, 2000);
        expect(m.navigate).toHaveBeenCalledTimes(0);
        expect(m.notify).toHaveBeenCalledTimes(2);
        expect(m.notify.mock.calls[0]![0]).toMatchObject({ kind: 'info', body: UNSUPPORTED_PRODUCT_TEXT });
        // 合法的鍵照常導覽
        await click(inRow('2330', 'watch-row-button')[0]!);
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: '2330' });
    });

    it('美股指數（US:IND:COMP）：以連動鍵取行情、顯示 COMP＋「指」與 index 價格；和同代碼個股分開；點列開各自的交易頁', async () => {
        const comp = us('COMP', 'NASDAQ Composite', { security_type: 'IND', reference: 24000, us_reference: undefined });
        m.quotes.set('US:IND:COMP', { tick: undefined, index: { code: 'US:IND:COMP', exchange: 'NASDAQ', date: '2026-11-24', time: '10:00:00', reference: '24000', open: '24010', high: '24100', low: '23990', close: '24063.3819' } });
        setWl({ items: [{ contract: comp }, { contract: us('COMP', 'Compass') }, { contract: us('SOX', 'PHLX Semiconductor', { security_type: 'IND', us_reference: undefined }) }] });
        await render();
        const row = (id: string, k = 'US:IND:COMP') => textOf(inRow(k, id)[0]!);
        await settleUntil(() => row('watch-price') !== '—', 2000); // 行情經列的節流計時器才重繪
        expect(m.useQuoteCalls).toEqual(expect.arrayContaining(['US:IND:COMP', 'US:COMP', 'US:IND:SOX']));
        expect([row('watch-code'), row('watch-market'), row('watch-price'), row('watch-change')]).toEqual(['COMP', '指', '24,063.38', '+63.38 +0.26%']);
        expect(inRow('US:IND:COMP', 'watch-us-ext')).toHaveLength(0);
        expect(inRow('US:IND:COMP', 'watch-row-ticket')).toHaveLength(0);
        expect([row('watch-market', 'US:COMP'), row('watch-price', 'US:COMP')]).toEqual(['美', '190.00']);
        expect([row('watch-price', 'US:IND:SOX'), row('watch-change', 'US:IND:SOX')]).toEqual(['—', '—']);
        await click(inRow('US:IND:COMP', 'watch-row-button')[0]!);
        await click(inRow('US:COMP', 'watch-row-button')[0]!);
        expect(m.navigate.mock.calls.map(c => c[0])).toEqual([{ name: 'trade', code: 'US:IND:COMP' }, { name: 'trade', code: 'US:COMP' }]);
        expect(m.notify).not.toHaveBeenCalled();
        // 編輯模式與移除確認也顯示 COMP
        await enterEdit();
        expect(inRow('US:IND:COMP', 'watch-more')[0]!.props['aria-label']).toBe('COMP 更多操作');
        await click(inRow('US:IND:COMP', 'watch-row-remove')[0]!);
        expect(textOf(one('watch-remove'))).toBe('確定從自選移除 COMP');
    });

    it('沒有「另有 N 檔美股」提示；清單只有美股時照常顯示列', async () => {
        setWl({ items: [{ contract: us('TSLA', 'Tesla', { trading_suspended: true }) }] });
        await render();
        expect(all('watch-us-hidden')).toHaveLength(0);
        expect(all('watch-empty')).toHaveLength(0);
        expect(view!.root.findAll(n => n.type === 'li' && n.props['data-code']).map(n => n.props['data-code'])).toEqual(['US:TSLA']);
        expect(textOf(inRow('US:TSLA', 'watch-us-suspended')[0]!)).toBe('暫停交易');
        expect(inRow('US:TSLA', 'watch-row-button')[0]!.props['aria-label']).toContain('暫停交易');
    });

    it('搜尋面板加入美股：addSymbol("US:AAPL", undefined, contract)；已在自選以連動鍵判斷', async () => {
        const tsla = { code: 'TSLA', name: 'Tesla', security_type: 'STK', exchange: 'NASDAQ', target_code: null, region: 'US' };
        m.searchProducts.mockResolvedValue([
            { code: 'AAPL', name: 'Apple', security_type: 'STK', exchange: 'NASDAQ', detail: '', region: 'US', key: 'US:AAPL', contract: us('AAPL', 'Apple') },
            { code: 'TSLA', name: 'Tesla', security_type: 'STK', exchange: 'NASDAQ', detail: '', region: 'US', contract: tsla },
        ]);
        await render();
        await click(one('watch-search'));
        await settleUntil(() => all('search-input').length === 1);
        await act(async () => { one('search-input').props.onChange({ target: { value: 'a' } }); });
        await settleUntil(() => all('search-result').length === 2);
        const adds = all('search-add');
        expect(textOf(adds[0]!)).toBe('已在自選');
        await click(adds[1]!);
        expect(addSymbol).toHaveBeenCalledWith('US:TSLA', undefined, tsla);
    });
});
