// 殼層與委託頁的條件單接點：路由與返回、分段切換、分頁徽章、背景讀取與建立面板的延遲載入；沒有伺服器時一切不變
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ watch: vi.fn(), watchLoads: 0, watchFails: false, wizardLoads: 0, absent: false }));

vi.mock('../lib/stream', () => ({ ensureStream: () => undefined }));
const TRADING = vi.hoisted(() => ({ trades: [] as object[], queries: { orders: { updatedAt: 1, error: null, needsReconcile: false, reasons: [] } } }));
vi.mock('../lib/trading-state', () => ({ useTradingState: () => TRADING, getTradingState: () => TRADING, subscribeTradingState: () => () => undefined, reconcileOrdersOnce: vi.fn(), canReleaseOrder: () => false, RECONCILE_REASON_LABELS: {} }));
vi.mock('../lib/trade', () => ({ notify: vi.fn(), cancelAllOrders: vi.fn() }));
vi.mock('../lib/shioaji', () => ({ cancelOrders: vi.fn() }));
vi.mock('../hooks/use-stream', () => ({ useTradingLive: () => true, useQuote: () => undefined }));
vi.mock('../lib/trade-mutations', () => ({ cancellationOutcome: vi.fn(), cancellationSummary: vi.fn() }));
vi.mock('../lib/shared-order', () => ({ isSharedOrder: () => false, isUnidentified: () => false, orderRowId: () => 'x', SHARED_ORDER_REASON: '', SHARED_ORDERS_PARTIAL: '' }));
vi.mock('../lib/account-store', () => ({ getAccountState: () => ({}) }));
vi.mock('../lib/privacy', () => ({ usePrivacyMode: () => false, usePrivacyMoney: () => false, maskMoney: (v: string) => v }));
vi.mock('../lib/esun/account-details', () => ({ useEsunOrderMeta: () => null }));
vi.mock('./components/account-switch-sheet', () => ({ mobileAccountLabel: () => '' }));
vi.mock('./components/route-badge', () => ({ routeBadgeText: () => '', useRowRoute: () => null, RouteBadge: () => null }));
vi.mock('../lib/working-order-quantity', () => ({ remainingWorkingOrderQuantity: (t: { remaining: number }) => t.remaining }));
vi.mock('./components/status-bar', () => ({ StatusBar: () => null }));
vi.mock('./components/esun-link-notice', () => ({ EsunLinkNotice: () => null }));
vi.mock('./components/toast-host', () => ({ ToastHost: () => null }));
vi.mock('./components/away-summary-host', () => ({ AwaySummaryHost: () => null }));
vi.mock('./components/price-alert-host', () => ({ PriceAlertHost: () => null }));
vi.mock('./components/order-confirm-sheet', () => ({ OrderConfirmSheet: () => null }));
vi.mock('./components/order-ticket-sheet', () => ({ OrderTicketSheet: () => null }));
// 委託頁只在清單有資料時才用到其他匯出（這裡的清單是空的）
vi.mock('./components/order-action-sheet', () => {
    const no = () => null;
    return { OrderActionSheet: no, isWorkingTrade: no, orderActionAvailability: no, tradeAccountKey: no, tradeAccountOf: no };
});
vi.mock('./components/order-row-quote', () => ({ hasRowQuote: () => false, OrderRowQuote: () => null }));
vi.mock('./components/quote-row', () => ({ FALLBACK_VISIBLE_ROWS: 20, useVisibilityTracker: () => null }));
vi.mock('./components/order-detail-sheet', () => ({ OrderDetailSheet: () => null }));
vi.mock('./routes/watchlist-page', () => ({ WatchlistPage: () => null, preloadWatchEditControls: async () => undefined }));
vi.mock('./routes/trade-page', () => ({ TradePage: () => null }));
vi.mock('./routes/market-page', () => ({ MarketPage: () => null }));
vi.mock('./routes/positions-page', () => ({ PositionsPage: () => null }));
vi.mock('./routes/account-page', () => ({ AccountPage: () => null }));
vi.mock('./hooks/use-risk-pnl-feed', () => ({ useRiskPnlFeed: () => undefined }));
vi.mock('./hooks/use-fill-sound', () => ({ useFillSound: () => undefined }));
vi.mock('./hooks/use-voice-broadcast', () => ({ useVoiceBroadcast: () => undefined }));
vi.mock('./hooks/use-wake-lock', () => ({ useWakeLock: () => undefined }));
vi.mock('./lib/resume-gate-runtime', () => ({ startResumeGate: () => () => undefined }));
vi.mock('./lib/watchlist-context', () => ({ WatchlistProvider: ({ children }: { children?: unknown }) => children }));
vi.mock('./components/cond/cond-page', async () => {
    const React = await import('react');
    return {
        CondPage: ({ onAbsent }: { onAbsent: () => void }) => {
            React.useEffect(() => { if (m.absent) onAbsent(); }, [onAbsent]);
            return React.createElement('div', { 'data-testid': 'mock-cond-page' });
        },
    };
});
vi.mock('./lib/deferred-modules', () => {
    const none = async () => ({});
    return {
        loadRankingList: none, loadHoldingsList: none, loadWatchSparkline: none, loadSearchSheet: none, loadWatchListSheet: none,
        loadNoticeCenterSheet: async () => ({ runCaExpiryCheck: async () => undefined }),
        loadCondWatch: async () => {
            m.watchLoads += 1;
            if (m.watchFails) throw new TypeError('Failed to fetch dynamically imported module');
            return { startCondWatch: m.watch };
        },
        loadCondWizardSheet: async () => {
            m.wizardLoads += 1;
            return { CondWizardSheet: ({ request }: { request: object | null }) => createElement('div', { 'data-testid': 'mock-wizard', 'data-open': String(request !== null) }) };
        },
    };
});

import { noteEngineContact, noteOpenPlans, resetEngineLinkForTest } from '../cond/client/engine-link';
import { MobileShell, tabAriaLabel } from './app';
import { closeCondWizard, openCondWizard, publishCondLink, resetCondLinkForTest } from './components/cond/cond-link';

let tree: ReactTestRenderer | undefined;
let stack: string[];
let win: EventTarget;
const all = (id: string) => tree!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); await vi.dynamicImportSettled(); }); await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
const hash = () => stack.at(-1)!;
const back = async () => { await act(async () => { stack.pop(); win.dispatchEvent(new Event('hashchange')); }); await flush(); };
const click = async (id: string) => { await act(async () => { all(id)[0]!.props.onClick({ preventDefault() {} }); }); await flush(); };
const render = async (start: string) => {
    stack = ['#/watchlist', start];
    await act(async () => { tree = create(createElement(MobileShell)); });
    await flush(50);
};

// 延遲載入的頁面先轉換好，測試中的 import 才會立即完成
beforeAll(async () => { await import('./routes/orders-page'); });
beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    win = new EventTarget();
    vi.stubGlobal('window', win);
    vi.stubGlobal('location', {
        pathname: '/mobile.html', search: '', reload: vi.fn(),
        get hash() { return hash(); },
        set hash(v: string) { stack.push(v); win.dispatchEvent(new Event('hashchange')); },
    });
    vi.stubGlobal('history', { state: null, replaceState: (_s: unknown, _t: string, url: string) => { stack[stack.length - 1] = url.slice(url.indexOf('#')); } });
    m.watch.mockReset();
    m.watchLoads = 0;
    m.watchFails = false;
    m.wizardLoads = 0;
    m.absent = false;
    TRADING.trades = [];
    resetEngineLinkForTest();
    resetCondLinkForTest();
});
afterEach(async () => {
    await act(async () => tree?.unmount());
    tree = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('沒有條件單伺服器', () => {
    it('委託頁沒有分段、徽章只算未成交、不載入背景讀取與面板', async () => {
        await render('#/orders');
        await flush(10_000);
        expect(all('page-orders')).toHaveLength(1);
        expect(all('orders-view')).toHaveLength(0);
        expect(all('tab-badge')).toHaveLength(0);
        expect(all('tab-orders')[0]!.props['aria-label']).toBe('委託');
        expect(m.watch).not.toHaveBeenCalled();
        expect(m.wizardLoads).toBe(0);
    });
    it('直接開 #/orders/conditional：確認沒有部署後回到委託，不留在歷史紀錄', async () => {
        m.absent = true;
        await render('#/orders/conditional');
        await flush();
        expect(stack).toEqual(['#/watchlist', '#/orders']);
        expect(all('page-orders')).toHaveLength(1);
    });
});

describe('有條件單伺服器', () => {
    beforeEach(() => { noteEngineContact(); });

    it('分段切換改網址但不新增歷史紀錄；返回回到前一頁', async () => {
        await render('#/orders');
        await click('orders-view-conditional');
        expect(stack).toEqual(['#/watchlist', '#/orders/conditional']);
        expect(all('mock-cond-page')).toHaveLength(1);
        expect(all('orders-view-conditional')[0]!.props['aria-selected']).toBe(true);
        expect(all('tab-orders')[0]!.props['aria-current']).toBe('page');
        await click('orders-view-list');
        expect(hash()).toBe('#/orders');
        expect(all('page-orders')).toHaveLength(1);
        await click('orders-view-conditional');
        await back();
        expect(hash()).toBe('#/watchlist');
        expect(all('mock-cond-page')).toHaveLength(0);
    });

    it('待處理數字：分段與分頁徽章；未知時不顯示舊數字', async () => {
        await render('#/orders');
        await act(async () => publishCondLink({ attention: 2, unknown: false, counts: {} }));
        expect(text(all('orders-view-conditional')[0]!)).toBe('條件單 2');
        await act(async () => publishCondLink({ attention: 0, unknown: true, counts: {} }));
        expect(text(all('orders-view-conditional')[0]!)).toBe('條件單・狀態未知');
        expect(all('tab-badge')).toHaveLength(0);
    });

    it('有未結束的條件但沒有在監看：每一頁的委託分頁都有「?」，和未成交筆數並存；恢復後消失', async () => {
        TRADING.trades = [{ remaining: 1 }];
        await render('#/watchlist');
        await act(async () => publishCondLink({ attention: 0, unknown: true, unwatched: true, counts: {} }));
        expect(all('tab-cond-unwatched')).toHaveLength(1);
        expect(text(all('tab-badge')[0]!)).toBe('1');
        expect(all('tab-orders')[0]!.props['aria-label']).toBe('委託（未成交 1 筆），條件單狀態未知，可能沒有在監看');
        await act(async () => publishCondLink({ attention: 0, unknown: false, unwatched: false, counts: {} }));
        expect(all('tab-cond-unwatched')).toHaveLength(0);
    });

    it('背景讀取載入失敗：標示未知；回到前景才再試，成功後不重複載入', async () => {
        const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        vi.stubGlobal('document', doc);
        const show = async (state: string) => { await act(async () => { doc.visibilityState = state; doc.dispatchEvent(new Event('visibilitychange')); }); await flush(); };
        noteOpenPlans(Date.now() + 86_400_000);
        m.watchFails = true;
        await render('#/orders');
        await flush(2_000);
        expect(m.watchLoads).toBe(1);
        expect(text(all('orders-view-conditional')[0]!)).toBe('條件單・狀態未知');
        expect(all('tab-cond-unwatched')).toHaveLength(1);
        m.watchFails = false;
        await show('hidden');
        expect(m.watchLoads).toBe(1);
        await show('visible');
        expect(m.watch).toHaveBeenCalledTimes(1);
        await show('hidden');
        await show('visible');
        expect(m.watchLoads).toBe(2);
        noteOpenPlans(null);
    });

    it('分頁徽章是未成交加待處理，報讀分開說', async () => {
        TRADING.trades = [{ remaining: 1 }, { remaining: 0 }];
        await render('#/watchlist');
        await act(async () => publishCondLink({ attention: 2, unknown: false, counts: {} }));
        expect(text(all('tab-badge')[0]!)).toBe('3');
        expect(all('tab-orders')[0]!.props['aria-label']).toBe('委託（未成交 1 筆），條件單 2 筆需要處理');
    });

    it('首屏完成後才啟動背景讀取；建立面板第一次開啟才載入', async () => {
        await render('#/watchlist');
        expect(m.watch).not.toHaveBeenCalled();
        await flush(2_000);
        expect(m.watch).toHaveBeenCalledTimes(1);
        expect(m.wizardLoads).toBe(0);
        await act(async () => openCondWizard());
        await flush();
        expect(m.wizardLoads).toBe(1);
        expect(all('mock-wizard')[0]!.props['data-open']).toBe('true');
        await act(async () => closeCondWizard());
        expect(all('mock-wizard')[0]!.props['data-open']).toBe('false');
    });
});

it('分頁的無障礙名稱分開列出', () => {
    expect(tabAriaLabel('委託', 0, false, 1)).toBe('委託，條件單 1 筆需要處理');
    expect(tabAriaLabel('委託', 0, true)).toBe('委託，待對帳');
});
