// 搜尋與切換商品面板的美股：
// - useProductSearch：輸入像美股代碼（英文字母開頭）才載入美股代碼清單；「a」→「aa」只觸發一次 ensureUsContracts；
//   清單就緒後以同一查詢重查；中文、數字不載入。
// - SearchSheet：美股結果以商品鍵 US:AAPL 判斷已在自選、開頁（看盤）；第二行加「美股」。
// - TradeSwitchSheet：美股結果切換到 US:AAPL、加入自選 addSymbol('US:AAPL', undefined, contract)；最近查看與自選區顯示 AAPL＋「美股」。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import { expiredMembers } from '../../lib/watchlist-expired';
import type { MobileWatchlist } from '../lib/watchlist-context';

const m = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    return {
        searchProducts: vi.fn(),
        ensureUsContracts: vi.fn(),
        status: 'idle' as 'idle' | 'loading' | 'ready' | 'unsupported',
        listeners,
        wl: null as unknown,
    };
});
vi.mock('../../lib/product-search', () => ({ searchProducts: m.searchProducts }));
// 美股指數清單：不發請求
vi.mock('../../lib/us/us-indices', async importOriginal => ({ ...(await importOriginal<typeof import('../../lib/us/us-indices')>()), ensureUsIndices: async () => undefined }));
vi.mock('../../lib/us/us-contracts', () => ({
    ensureUsContracts: m.ensureUsContracts,
    subscribeUsContracts: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
    usCatalogStatus: () => m.status,
}));
vi.mock('../lib/watchlist-context', () => ({ useOptionalMobileWatchlist: () => m.wl }));

import { looksLikeUsQuery, SEARCH_DEBOUNCE_MS, useProductSearch } from '../hooks/use-product-search';
import { RECENT_CODES_KEY } from '../lib/recent-codes';
import { SearchSheet } from './search-sheet';
import { TradeSwitchSheet } from './trade-switch-sheet';

const appleContract = { code: 'AAPL', name: 'Apple', security_type: 'STK', exchange: 'NASDAQ', target_code: null, region: 'US' };
const apple = { code: 'AAPL', name: 'Apple', security_type: 'STK', exchange: 'NASDAQ', detail: 'NASDAQ', region: 'US', key: 'US:AAPL', contract: appleContract };
const twAapl = { code: 'AAPL', name: '同代碼台股', security_type: 'STK', exchange: 'TSE', detail: '上市' };

let view: ReactTestRenderer | undefined;
let store: Map<string, string>;
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const byTestId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    m.searchProducts.mockReset().mockResolvedValue([]);
    m.ensureUsContracts.mockReset().mockImplementation(() => {
        m.status = 'loading';
        return new Promise<void>(() => undefined);
    });
    m.status = 'idle';
    m.listeners.clear();
    m.wl = null;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

function Probe({ query }: { query: string }) {
    useProductSearch(query, true);
    return null;
}

describe('useProductSearch：美股代碼清單', () => {
    it('looksLikeUsQuery：英文字母開頭才算', () => {
        expect(looksLikeUsQuery('aa')).toBe(true);
        expect(looksLikeUsQuery(' BRK.B ')).toBe(true);
        expect(looksLikeUsQuery('2330')).toBe(false);
        expect(looksLikeUsQuery('台積')).toBe(false);
    });

    it('「a」→「aa」只觸發一次 ensureUsContracts；就緒後以同一查詢重查', async () => {
        await act(async () => { view = create(createElement(Probe, { query: '台積' })); });
        expect(m.ensureUsContracts).not.toHaveBeenCalled();
        await act(async () => { view!.update(createElement(Probe, { query: 'a' })); });
        await act(async () => { view!.update(createElement(Probe, { query: 'aa' })); });
        expect(m.ensureUsContracts).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); });
        expect(m.searchProducts).toHaveBeenCalledTimes(1);
        expect(m.searchProducts.mock.calls[0]![0]).toBe('aa');
        // 清單就緒：重查一次（美股列會併進結果），不再呼叫 ensureUsContracts
        await act(async () => { m.status = 'ready'; m.listeners.forEach(l => l()); });
        await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); });
        expect(m.searchProducts).toHaveBeenCalledTimes(2);
        expect(m.searchProducts.mock.calls[1]![0]).toBe('aa');
        expect(m.ensureUsContracts).toHaveBeenCalledTimes(1);
    });
});

describe('SearchSheet：美股結果', () => {
    it('已在自選以 US:AAPL 判斷（同代碼台股不算）；開頁傳 US:AAPL；第二行加「美股」、鍵名「看盤」', async () => {
        m.searchProducts.mockResolvedValue([apple, twAapl]);
        const onAdd = vi.fn(async () => undefined);
        const onOpenTrade = vi.fn();
        await act(async () => {
            view = create(createElement(SearchSheet, { open: true, onClose: vi.fn(), watchedCodes: new Set(['US:AAPL']), canAdd: true, onAdd, onOpenTrade }));
        });
        await act(async () => { view!.root.find(n => n.props['data-testid'] === 'search-input').props.onChange({ target: { value: 'aapl' } }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); });
        const rows = byTestId('search-result');
        expect(rows).toHaveLength(2);
        const add = (i: number) => rows[i]!.find(n => n.props['data-testid'] === 'search-add');
        expect(textOf(add(0))).toBe('已在自選');
        expect(textOf(add(1))).toBe('加入自選');
        expect(textOf(rows[0]!)).toContain('美股');
        expect(textOf(rows[0]!.find(n => n.props['data-testid'] === 'search-trade'))).toBe('看盤');
        await act(async () => { rows[0]!.find(n => n.props['data-testid'] === 'search-trade').props.onClick(); });
        expect(onOpenTrade).toHaveBeenCalledWith('US:AAPL');
        await act(async () => { add(1).props.onClick(); });
        expect(onAdd).toHaveBeenCalledWith(twAapl);
    });
});

describe('TradeSwitchSheet：美股', () => {
    const addSymbol = vi.fn(async () => undefined);
    const watchlist = (items: unknown[]) => ({ items, loading: false, structureBusy: false, loadError: null, addSymbol }) as unknown as MobileWatchlist;
    const render = async (currentCode = '2330') => {
        await act(async () => {
            view = create(createElement(TradeSwitchSheet, { open: true, onClose: vi.fn(), onSelect, currentCode }));
        });
    };
    const onSelect = vi.fn();
    beforeEach(() => {
        addSymbol.mockReset().mockResolvedValue(undefined);
        onSelect.mockReset();
    });

    it('搜尋結果：切換到 US:AAPL；加入自選 addSymbol("US:AAPL", undefined, contract)', async () => {
        m.wl = watchlist([{ contract: { code: '2330', name: '台積電', security_type: 'STK' } }]);
        m.searchProducts.mockResolvedValue([apple]);
        await render();
        await act(async () => { byTestId('trade-switch-input')[0]!.props.onChange({ target: { value: 'aapl' } }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS + 5); });
        const pick = byTestId('trade-switch-pick')[0]!;
        expect(pick.props['data-code']).toBe('US:AAPL');
        expect(textOf(pick)).toContain('AAPL');
        expect(textOf(pick)).toContain('美股');
        await act(async () => { pick.props.onClick(); });
        expect(onSelect).toHaveBeenCalledWith('US:AAPL');
        await act(async () => { byTestId('trade-switch-add')[0]!.props.onClick(); });
        expect(addSymbol).toHaveBeenCalledWith('US:AAPL', undefined, appleContract);
    });

    it('已到期或下市的自選不列為切換目標', async () => {
        const gone = { code: 'TXFA6', name: '已到期或下市', security_type: 'FUT' } as unknown as ContractInfo;
        expiredMembers.add(gone);
        m.wl = watchlist([{ contract: gone }, { contract: appleContract }]);
        await render();
        const watched = byTestId('trade-switch-watchlist')[0]!.findAll(n => n.props['data-testid'] === 'trade-switch-pick');
        expect(watched.map(n => n.props['data-code'])).toEqual(['US:AAPL']);
    });

    it('空白查詢：最近查看與自選的美股列顯示 AAPL＋「美股」、以 US:AAPL 切換；目前商品標示', async () => {
        store.set(RECENT_CODES_KEY, JSON.stringify([{ code: 'US:TSLA', name: 'Tesla', securityType: 'STK' }]));
        m.wl = watchlist([{ contract: appleContract }]);
        await render('US:AAPL');
        const recent = byTestId('trade-switch-recent')[0]!.findAll(n => n.props['data-testid'] === 'trade-switch-pick');
        expect(recent.map(n => n.props['data-code'])).toEqual(['US:TSLA']);
        expect(textOf(recent[0]!)).toBe('TSLATesla美股');
        await act(async () => { recent[0]!.props.onClick(); });
        expect(onSelect).toHaveBeenCalledWith('US:TSLA');
        const watched = byTestId('trade-switch-watchlist')[0]!.findAll(n => n.props['data-testid'] === 'trade-switch-pick');
        expect(watched.map(n => n.props['data-code'])).toEqual(['US:AAPL']);
        expect(watched[0]!.props['aria-current']).toBe('true');
    });
});
