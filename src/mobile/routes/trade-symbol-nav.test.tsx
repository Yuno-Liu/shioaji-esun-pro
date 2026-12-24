// 交易頁［上一檔］［下一檔］（設計規格 §7.3）：連按合併、換商品途中不能對舊商品下單、面板開著或送單中沒有作用、
// 不繞圈、replace 導覽、分頁沿用、自選補上。圖表、五檔、明細以替身取代；路由用真的 hash-router（location／history 替身）。
import '../../test/server-mode-confirmed';
import { createElement, useSyncExternalStore } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    contracts: new Map<string, unknown>(),
    ensureContract: vi.fn(),
    fetchSnapshots: vi.fn(),
    useQuote: vi.fn(),
    wl: null as unknown,
    wlListeners: new Set<() => void>(),
    confirm: null as unknown,
    depth: [] as string[],
    send: vi.fn(),
}));
vi.mock('../../hooks/use-stream', () => ({ useStreamStatus: () => 'live', useQuote: m.useQuote }));
vi.mock('../hooks/use-paced-quote', async importOriginal => ({ ...await importOriginal<typeof import('../hooks/use-paced-quote')>(), usePacedQuote: m.useQuote, useTickQuote: m.useQuote }));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: (code: string | null) => (code ? m.contracts.get(code) : undefined),
    getCachedContract: (code: string) => m.contracts.get(code),
    ensureContract: m.ensureContract,
    primeContract: vi.fn(),
}));
const POSITION = { id: 1, code: '2330', direction: 'Buy', quantity: 1000, price: 1000, last_price: 1085, pnl: 1, yd_quantity: 0, cond: 'Cash' };
const TRADING = { trades: [], positions: [POSITION, { ...POSITION, id: 2, code: '2317' }] };
vi.mock('../../lib/trading-state', () => ({ useTradingState: () => TRADING }));
vi.mock('../../lib/shioaji', () => ({ fetchSnapshots: m.fetchSnapshots, placeStockOrder: m.send, placeFuturesOrder: m.send, cancelOrder: m.send, updateOrderPrice: m.send, updateOrderQty: m.send }));
vi.mock('../../lib/trade', () => ({ notify: vi.fn(), placeQuickOrder: m.send }));
vi.mock('../../lib/order-confirm', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/order-confirm')>(), getPendingOrderConfirm: () => m.confirm }));
vi.mock('../lib/regulatory-punish', () => ({ usePunishedCodes: () => new Set(), usePunishedListLoaded: () => true }));
vi.mock('../lib/watchlist-context', () => ({
    useOptionalMobileWatchlist: () => useSyncExternalStore(l => { m.wlListeners.add(l); return () => { m.wlListeners.delete(l); }; }, () => m.wl),
}));
vi.mock('../components/trade-chart', async () => {
    const { createElement: h } = await import('react');
    return { TradeChart: ({ code, period }: { code: string; period: string }) => h('div', { 'data-testid': 'chart', 'data-code': code, 'data-period': period }) };
});
vi.mock('../components/tick-list', () => ({ TickList: () => null }));
vi.mock('../components/depth-ladder', async () => {
    const { createElement: h } = await import('react');
    return { DepthLadder: ({ code }: { code: string }) => { m.depth.push(code); return h('div', { 'data-testid': 'depth', 'data-code': code }); }, DepthOddToggle: () => null, depthOddCapable: () => false };
});
vi.mock('../components/derivs/deriv-entry', () => ({ DerivEntry: () => null, DerivSheetHost: () => null }));
vi.mock('../components/cond/cond-entry', () => ({ CondTradeEntry: () => null }));
vi.mock('../components/company/load-company-tab', async () => {
    const { createElement: h } = await import('react');
    return { loadCompanyTab: async () => ({ CompanyTab: ({ contract }: { contract?: { code: string } }) => h('div', { 'data-testid': 'company', 'data-code': contract?.code }) }) };
});
vi.mock('../components/market/load-index-overview', async () => {
    const { createElement: h } = await import('react');
    return { loadIndexOverview: async () => ({ IndexPanel: () => h('div', { 'data-testid': 'index-panel' }) }) };
});
vi.mock('./load-us-trade-view', async () => {
    const { createElement: h } = await import('react');
    return { loadUsTradeView: async () => ({ UsTradeView: ({ code }: { code: string }) => h('div', { 'data-testid': 'us-page', 'data-code': code }) }) };
});

import { closeCondWizard, openCondWizard, resetCondLinkForTest } from '../components/cond/cond-link';
import { closeDerivSheet, openDerivSheet } from '../lib/deriv-link';
import { closePriceAlerts, openPriceAlerts } from '../lib/price-alert-link';
import { SYMBOL_STEP_MS } from '../hooks/use-symbol-nav';
import { navigate, useHashRoute } from '../lib/hash-router';
import { closeTicket, getMobileUi, openOrderAction, openTicket, resetMobileUiForTest } from '../lib/mobile-store';
import { registerSheet, resetSheetStackForTest } from '../lib/sheet-stack';
import { noteWatchOrder, rememberSymbolList, resetSymbolListForTest } from '../lib/symbol-list';
import { beginOrderDispatch, resetTradingActivityForTest } from '../lib/trading-activity';
import { TradeSwitchSheet } from '../components/trade-switch-sheet';
import { TradePage } from './trade-page';

const NAMES: Record<string, string> = { 2330: '台積電', 2317: '鴻海', 2454: '聯發科', 2603: '長榮' };
const contract = (code: string, over: object = {}) => ({
    exchange: 'TSE', code, security_type: 'STK', target_code: null, name: NAMES[code] ?? code, region: 'TW', currency: 'TWD',
    limit_up: 1175, limit_down: 963, reference: 1070, day_trade: 'Yes', update_date: '', category: '', margin_trading_balance: 0, short_selling_balance: 0, ...over,
} as unknown as ContractInfo);
const items = (...keys: string[]) => keys.map(key => ({ key, name: NAMES[key] }));

let loc: { hash: string; pathname: string; search: string };
let replaceState: ReturnType<typeof vi.fn>;
let view: ReactTestRenderer | undefined;

function App() {
    const route = useHashRoute();
    return route.name === 'trade' ? createElement(TradePage, { code: route.code }) : createElement('div', { 'data-testid': 'list-page' });
}
const all = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const one = (id: string) => all(id)[0]!;
const text = (n: unknown): string => (typeof n === 'string' ? n : ((n as { children?: unknown[] }).children ?? []).map(text).join(''));
const press = (id: 'symbol-prev' | 'symbol-next') => act(async () => { one(id).props.onClick(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function open(code: string, ...list: string[]) {
    if (list.length) rememberSymbolList('自選「主要」', items(...list), code);
    loc.hash = `#/trade/${code}`;
    await act(async () => { view = create(createElement(App)); });
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    loc = { hash: '', pathname: '/mobile.html', search: '' };
    replaceState = vi.fn((_s: unknown, _t: string, url: string) => { loc.hash = url.slice(url.indexOf('#')); });
    vi.stubGlobal('location', loc);
    vi.stubGlobal('history', { state: null, replaceState });
    m.contracts = new Map(Object.keys(NAMES).map(c => [c, contract(c)]));
    m.ensureContract.mockReset().mockResolvedValue(undefined);
    m.fetchSnapshots.mockReset().mockResolvedValue([]);
    m.useQuote.mockReset().mockReturnValue({ tick: { code: '2330', close: '1085', price_chg: '15', pct_chg: '1.4', total_volume: 1 } });
    m.wl = null;
    m.confirm = null;
    m.depth = [];
    m.send.mockReset();
    resetSymbolListForTest();
    resetMobileUiForTest();
    resetTradingActivityForTest();
    resetCondLinkForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetSheetStackForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('上一檔／下一檔', () => {
    it('名稱寫出目標商品；到頭到尾停用、不繞圈；位置放在群組名稱', async () => {
        await open('2330', '2330', '2317', '2454');
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2317 鴻海');
        expect(one('symbol-prev').props['aria-label']).toBe('上一檔（已到第一檔）');
        expect(one('symbol-prev').props['aria-disabled']).toBe(true);
        expect(one('symbol-nav').props['aria-label']).toBe('自選「主要」，第 1 檔，共 3 檔');
        expect(text(one('symbol-position'))).toBe('1/3');
        await press('symbol-prev');
        await wait(SYMBOL_STEP_MS * 2);
        expect(replaceState).not.toHaveBeenCalled();
        expect(one('chart').props['data-code']).toBe('2330');
    });

    it('連按合併：標頭馬上是目標，只載入最後一檔，以 replace 導覽', async () => {
        await open('2330', '2330', '2317', '2454', '2603');
        m.ensureContract.mockClear();
        m.fetchSnapshots.mockClear();
        await press('symbol-next');
        expect(text(one('symbol-pending-title'))).toBe('2317 鴻海');
        await wait(SYMBOL_STEP_MS - 50);
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS - 50);
        await press('symbol-next');
        expect(text(one('symbol-pending-title'))).toBe('2603 長榮');
        expect(text(one('symbol-position'))).toBe('4/4');
        // 已到最後一檔：再按不會繞回第一檔
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(replaceState).toHaveBeenCalledTimes(1);
        expect(loc.hash).toBe('#/trade/2603');
        expect(all('symbol-pending-title')).toHaveLength(0);
        expect(one('chart').props['data-code']).toBe('2603');
        expect(m.ensureContract.mock.calls.map(c => c[0])).toEqual(['2603']);
        expect(m.fetchSnapshots.mock.calls.map(c => c[0][0].code)).toEqual(['2603']);
        // 清單跟著走到新商品
        expect(one('symbol-prev').props['aria-label']).toBe('上一檔 2454 聯發科');
    });

    it('換商品途中：舊商品的價格、五檔、平倉、圖表都不在，買賣鍵停用；換好後買賣是畫面上的商品', async () => {
        await open('2330', '2330', '2317');
        expect(all('depth')).toHaveLength(1);
        expect(all('trade-position-close')).toHaveLength(1);
        await press('symbol-next');
        for (const id of ['depth', 'chart', 'trade-position-close', 'trade-price', 'trade-switch', 'trade-stats']) expect(all(id), id).toHaveLength(0);
        expect(one('trade-buy').props.disabled).toBe(true);
        expect(one('trade-sell').props.disabled).toBe(true);
        expect(JSON.stringify(view!.toJSON())).not.toContain('1,085');
        await wait(SYMBOL_STEP_MS);
        expect(one('trade-buy').props.disabled).toBe(false);
        await act(async () => { one('trade-buy').props.onClick(); });
        expect(getMobileUi().ticket).toMatchObject({ code: '2317', action: 'Buy' });
        expect(m.send).not.toHaveBeenCalled();
    });

    it('面板、下單面板、委託操作、設條件單（含載入中）、確認開著，或委託送出中：按了沒有作用', async () => {
        await open('2330', '2330', '2317');
        const still = async () => {
            await press('symbol-next');
            await wait(SYMBOL_STEP_MS * 2);
            expect(all('symbol-pending-title')).toHaveLength(0);
            expect(loc.hash).toBe('#/trade/2330');
        };
        const sheet = registerSheet({ layer: 'sheet', getPanel: () => null, isDismissible: () => true, requestClose: () => undefined });
        await still();
        await act(async () => sheet.unregister());
        openTicket({ code: '2330' });
        await still();
        closeTicket();
        openOrderAction('t1');
        await still();
        resetMobileUiForTest();
        // 設條件單的面板還沒載入完：面板堆疊是空的，畫面上什麼都沒有
        openCondWizard({ problem: null });
        await still();
        closeCondWizard();
        openPriceAlerts('2330');
        await still();
        closePriceAlerts();
        // 股期・權證的面板也一樣：還在載入時就不能換商品
        openDerivSheet('2330');
        await still();
        closeDerivSheet();
        m.confirm = {};
        await still();
        m.confirm = null;
        const done = beginOrderDispatch();
        await still();
        done();
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/2317');
    });

    it('按回原本那一檔：不導覽，原商品的頁面重新掛上並可下單', async () => {
        await open('2330', '2330', '2317');
        await press('symbol-next');
        await press('symbol-prev');
        expect(text(one('symbol-pending-title'))).toBe('2330 台積電');
        expect(one('trade-buy').props.disabled).toBe(true);
        await wait(SYMBOL_STEP_MS);
        expect(replaceState).not.toHaveBeenCalled();
        expect(one('chart').props['data-code']).toBe('2330');
        expect(one('trade-buy').props.disabled).toBe(false);
    });

    it('換商品途中按返回鍵：不再導覽，不蓋掉上一頁的紀錄', async () => {
        await open('2330', '2330', '2317');
        await press('symbol-next');
        // 網址已換、hashchange 還沒送達
        loc.hash = '#/watchlist';
        await wait(SYMBOL_STEP_MS);
        expect(replaceState).not.toHaveBeenCalled();
        expect(loc.hash).toBe('#/watchlist');
    });

    it('換商品途中離開交易頁或換到別的商品：這次切換作廢', async () => {
        await open('2330', '2330', '2317');
        await press('symbol-next');
        await act(async () => { navigate({ name: 'trade', code: '2454' }, { replace: true }); });
        expect(one('chart').props['data-code']).toBe('2454');
        await wait(SYMBOL_STEP_MS * 2);
        expect(loc.hash).toBe('#/trade/2454');
        await act(async () => { navigate({ name: 'trade', code: '2330' }, { replace: true }); });
        await press('symbol-next');
        await act(async () => { navigate({ name: 'watchlist' }, { replace: true }); });
        await wait(SYMBOL_STEP_MS * 2);
        expect(loc.hash).toBe('#/watchlist');
        expect(all('list-page')).toHaveLength(1);
    });

    it('瀏覽器拒絕改網址：回到原商品，不卡在切換中', async () => {
        await open('2330', '2330', '2317');
        replaceState.mockImplementation(() => { throw new Error('SecurityError'); });
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(all('symbol-pending-title')).toHaveLength(0);
        expect(one('chart').props['data-code']).toBe('2330');
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2317 鴻海');
    });

    it('進場後清單重排不影響：照進場時的順序走', async () => {
        await open('2330', '2330', '2317', '2454');
        noteWatchOrder('main', ['2454', '2330', '2317']);
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/2454');
        expect(one('symbol-next').props['aria-disabled']).toBe(true);
    });

    it('沿用選的分頁；以其他方式換商品時回到五檔', async () => {
        await open('2330', '2330', '2317');
        const tab = (label: string) => view!.root.findAll(n => n.type === 'button' && n.props.role === 'tab').find(n => text(n) === label)!;
        await act(async () => { tab('明細').props.onClick(); });
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(tab('明細').props['aria-selected']).toBe(true);
        expect(all('depth')).toHaveLength(0);
        await act(async () => { navigate({ name: 'trade', code: '2454' }, { replace: true }); });
        expect(tab('五檔').props['aria-selected']).toBe(true);
    });

    it('選了公司再換到加權：只有大盤內容，沒有公司區塊；再下一檔股票仍是公司', async () => {
        m.contracts.set('IX0001', contract('IX0001', { security_type: 'IND', name: '加權指數' }));
        await open('2330', '2330', 'IX0001', '2317');
        const tab = (label: string) => view!.root.findAll(n => n.type === 'button' && n.props.role === 'tab').find(n => text(n) === label)!;
        await act(async () => { tab('公司').props.onClick(); });
        expect(one('company').props['data-code']).toBe('2330');
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(all('index-panel')).toHaveLength(1);
        expect(all('trade-company')).toHaveLength(0);
        expect(all('company')).toHaveLength(0);
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/2317');
        expect(tab('公司').props['aria-selected']).toBe(true);
        expect(one('company').props['data-code']).toBe('2317');
    });

    it('換到美股、指數：仍有上一檔／下一檔，沒有買賣鍵', async () => {
        m.contracts.set('TSE001', contract('TSE001', { security_type: 'IND', name: '加權指數' }));
        await open('2330', '2330', 'US:AAPL', 'TSE001');
        await press('symbol-next');
        expect(text(one('symbol-pending-title'))).toBe('AAPL');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/US:AAPL');
        expect(all('us-page')).toHaveLength(1);
        expect(all('trade-buy')).toHaveLength(0);
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/TSE001');
        expect(all('trade-buy')).toHaveLength(0);
        expect(one('symbol-prev').props['aria-label']).toBe('上一檔 AAPL');
    });

    it('不為上一檔、下一檔訂閱行情或查合約', async () => {
        await open('2317', '2330', '2317', '2454');
        const codes = new Set(m.useQuote.mock.calls.map(c => c[0]).filter(Boolean));
        expect([...codes]).toEqual(['2317']);
        expect(m.ensureContract.mock.calls.map(c => c[0])).toEqual(['2317']);
    });
});

describe('直接開啟交易頁：用目前自選清單', () => {
    const wl = (codes: string[], over: object = {}) => ({
        items: codes.map(c => ({ contract: contract(c) })), activeListId: 'main', serverLists: [{ id: 'main', name: '主要', contracts: [] }],
        loading: false, structureBusy: false, loadError: false, ...over,
    });
    const setWl = (next: unknown) => act(async () => { m.wl = next; m.wlListeners.forEach(l => l()); });

    it('在自選裡才有；順序依自選頁最近顯示的排序；自選更新不重繪交易頁', async () => {
        noteWatchOrder('main', ['2454', '2330', '2317']);
        m.wl = wl([], { loading: true });
        await open('2330');
        expect(all('symbol-nav')).toHaveLength(0);
        await setWl(wl(['2330', '2317', '2454']));
        expect(one('symbol-prev').props['aria-label']).toBe('上一檔 2454 聯發科');
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2317 鴻海');
        const rendered = m.depth.length;
        await setWl(wl(['2317', '2454', '2330']));
        expect(m.depth.length).toBe(rendered);
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2317 鴻海');
    });

    it('不在自選裡、或自選只有這一檔：不顯示，買賣鍵照舊', async () => {
        m.wl = wl(['2317', '2454']);
        await open('2330');
        expect(all('symbol-nav')).toHaveLength(0);
        expect(all('trade-buy')).toHaveLength(1);
        await setWl(wl(['2330']));
        expect(all('symbol-nav')).toHaveLength(0);
    });

    it('從別的清單點進來時不用自選', async () => {
        m.wl = wl(['2330', '2317']);
        await open('2330', '2330', '2603');
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2603 長榮');
    });

    const switchTo = async (code: string) => {
        await act(async () => { view!.root.find(n => n.type === TradeSwitchSheet).props.onSelect(code); });
        expect(loc.hash).toBe(`#/trade/${code}`);
    };

    it('走到舊清單剛好停住的那一檔：仍用自選，不跳去舊清單', async () => {
        m.wl = wl(['2317', '2330', '2454']);
        rememberSymbolList('盤中異動', items('2330', '2603'), '2330');
        await open('2317');
        expect(one('symbol-nav').props['aria-label']).toContain('自選「主要」');
        await press('symbol-next');
        await wait(SYMBOL_STEP_MS);
        expect(loc.hash).toBe('#/trade/2330');
        expect(one('symbol-nav').props['aria-label']).toContain('自選「主要」');
        expect(one('symbol-next').props['aria-label']).toBe('下一檔 2454 聯發科');
    });

    it('在交易頁搜尋不在清單裡的商品，而舊清單剛好停在它：不沿用舊清單', async () => {
        rememberSymbolList('盤中異動', items('2330', '2603'), '2330');
        m.wl = wl(['2317', '2454']);
        await open('2317');
        await act(async () => { one('trade-switch').props.onClick(); });
        await switchTo('2330');
        expect(all('symbol-nav')).toHaveLength(0);
    });
});
