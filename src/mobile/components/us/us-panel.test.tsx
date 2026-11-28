// 美股交易頁 panel（第 3 期）：「最佳一檔｜明細」分頁、行情狀態說明（不支援／收不到行情／訂閱失敗／非交易時段）、
// 重試（重新 retain＋強制重抓快照）、手機規格 S1（送單、改單、刪單、開下單面板 0 次）。
// 串流狀態、訂閱登記、快照、時鐘都以替身控制；計時用假時鐘（10 秒判斷）。不打任何 API。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import type { UsClock } from '../../../lib/us/us-session-view';
import { parseUsSnapshotRow, UsHistoryUnavailable, type UsSnapshot } from '../../../lib/us/us-history';
import { recordUsTick, resetUsQuotesForTest } from '../../../lib/us/us-quotes';

const m = vi.hoisted(() => ({
    stream: 'live' as string,
    statusListeners: new Set<() => void>(),
    bidask: undefined as unknown,
    registered: new Set<string>(),
    owner: true,
    historyAvailable: true,
    catalog: 'idle' as string,
    clock: { phase: 'post', date: '2026-11-27', lastPost: '2026-11-27' } as UsClock,
    fetchSnap: vi.fn(),
    loadHistory: vi.fn(),
    releases: [] as ReturnType<typeof vi.fn>[],
    retainContractQuotes: vi.fn(),
    retainQuote: vi.fn(),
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
vi.mock('../../../lib/stream', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/stream')>()),
    getStreamStatus: () => m.stream,
    subscribeStatusStore: (l: () => void) => { m.statusListeners.add(l); return () => { m.statusListeners.delete(l); }; },
    getQuote: (code: string) => (code === 'US:AAPL' && m.bidask ? { bidask: m.bidask } : undefined),
    subscribeQuoteStore: () => () => undefined,
    getRegisteredSubscription: (code: string, type: string) => (m.registered.has(`${code}:${type}`) ? { code, quote_type: type } : undefined),
    isStreamOwner: () => m.owner,
}));
vi.mock('../../../lib/quote-ownership', () => ({ retainQuote: m.retainQuote, retainContractQuotes: m.retainContractQuotes }));
vi.mock('../../../lib/contracts-cache', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/contracts-cache')>()),
    getCachedContract: (code: string) => (code === 'US:AAPL' ? contract : undefined),
    useContract: (code: string | null) => (code === 'US:AAPL' ? contract : undefined),
}));
vi.mock('../../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
    usHistoryAvailable: () => m.historyAvailable,
}));
vi.mock('../../../lib/us/us-contracts', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-contracts')>()),
    usCatalogStatus: () => m.catalog,
}));
vi.mock('../../../lib/us/us-tape', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-tape')>()),
    loadUsTapeHistory: m.loadHistory,
}));
vi.mock('../../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => m.clock }));
vi.mock('../../../lib/shioaji', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/shioaji')>()),
    placeStockOrder: m.send.placeStockOrder,
    placeFuturesOrder: m.send.placeFuturesOrder,
    cancelOrder: m.send.cancelOrder,
    updateOrderPrice: m.send.updateOrderPrice,
    updateOrderQty: m.send.updateOrderQty,
}));
vi.mock('../../lib/mobile-order', () => ({ submitMobileOrder: m.send.submitMobileOrder }));
vi.mock('../../lib/mobile-store', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/mobile-store')>()),
    openTicket: m.send.openTicket,
}));

import { US_FEED_GRACE_MS } from '../../hooks/use-us-feed-status';
import { UsPanel, usSnapTimeLabel } from './us-panel';

const contract = { code: 'AAPL', exchange: 'NASDAQ', security_type: 'STK', region: 'US', name: 'Apple', target_code: null } as unknown as ContractInfo;
/** 真實快照樣本（2026-11-27 AAPL 盤後，美東 16:59:41） */
const snap = (): UsSnapshot => parseUsSnapshotRow({
    region: 'US', ts: 1795816781211080000, trade_date: '2026-11-27', code: 'AAPL', exchange: 'NASDAQ', open: 358.44, high: 359.5, low: 355.64, close: 358.54,
    reference: 355.58, change_price: 2.96, change_rate: 0.83, total_volume: 22683824, buy_price: 359.1, sell_price: 359.3, buy_volume: 2, sell_volume: 35,
    session: 'AfterHours', last_price: 359.2562, ext_close: 359.2894, ext_high: 359.38, ext_low: 358.0,
})!;

let view: ReactTestRenderer | undefined;
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const panelText = () => text(byId('us-panel')[0]!);
const feedStatus = () => byId('us-panel')[0]!.props['data-feed-status'] as string;
const forceCalls = () => m.fetchSnap.mock.calls.filter(c => (c[2] as { force?: boolean } | undefined)?.force === true).length;

async function settle() {
    for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}
async function mount() {
    await act(async () => { view = create(createElement(UsPanel, { quoteKey: 'US:AAPL', contract })); });
    await settle();
}
async function wait(ms: number) {
    await act(async () => { vi.advanceTimersByTime(ms); });
    await settle();
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    m.stream = 'live';
    m.statusListeners.clear();
    m.bidask = undefined;
    m.registered = new Set(['US:AAPL:Tick', 'US:AAPL:BidAsk']);
    m.owner = true;
    m.historyAvailable = true;
    m.catalog = 'idle';
    m.clock = { phase: 'post', date: '2026-11-27', lastPost: '2026-11-27' };
    m.fetchSnap.mockReset().mockResolvedValue(snap());
    m.loadHistory.mockReset().mockResolvedValue([]);
    m.releases = [];
    m.retainContractQuotes.mockReset().mockImplementation(() => { const r = vi.fn(); m.releases.push(r); return r; });
    m.retainQuote.mockReset().mockReturnValue(() => undefined);
    Object.values(m.send).forEach(f => f.mockReset());
});
afterEach(async () => {
    // 手機規格 S1：任何路徑都不送出、修改、取消委託，也不開下單面板
    for (const [k, f] of Object.entries(m.send)) expect(f, `S1：${k}`).not.toHaveBeenCalled();
    await act(async () => view?.unmount());
    view = undefined;
    resetUsQuotesForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('美股 panel：分頁', () => {
    it('只有「最佳一檔｜明細」；預設一檔，明細第一次切入才掛載並抓歷史，切走只隱藏', async () => {
        await mount();
        const tabs = view!.root.findAll(n => n.type === 'button' && n.props.role === 'tab').map(n => text(n));
        expect(tabs).toEqual(['最佳一檔', '明細']);
        expect(byId('us-best-quote')).toHaveLength(1);
        expect(byId('us-tick-list')).toHaveLength(0);
        expect(m.loadHistory).not.toHaveBeenCalled();
        await act(async () => { byId('us-panel-ticks')[0]!.props.onClick(); });
        await settle();
        expect(byId('us-best-quote')).toHaveLength(0);
        expect(byId('us-tick-list')[0]!.props.hidden).toBe(false);
        expect(m.loadHistory).toHaveBeenCalledTimes(1);
        await act(async () => { byId('us-panel-book')[0]!.props.onClick(); });
        expect(byId('us-tick-list')[0]!.props.hidden).toBe(true);
        expect(m.loadHistory).toHaveBeenCalledTimes(1);
    });
});

describe('美股 panel：行情狀態', () => {
    it('伺服器版本不支援（沒有美股歷史）：「這個伺服器版本沒有美股歷史行情」＋「重新載入頁面」', async () => {
        m.historyAvailable = false;
        const reload = vi.fn();
        vi.stubGlobal('window', { location: { reload } });
        await mount();
        expect(feedStatus()).toBe('unsupported');
        expect(text(byId('us-feed-unsupported')[0]!)).toContain('這個伺服器版本沒有美股歷史行情');
        expect(byId('us-feed-retry')).toHaveLength(0);
        await act(async () => { byId('us-feed-reload')[0]!.props.onClick(); });
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('不支援的其他來源：代碼清單 unsupported、快照丟 UsHistoryUnavailable', async () => {
        m.catalog = 'unsupported';
        await mount();
        expect(feedStatus()).toBe('unsupported');
        await act(async () => view!.unmount());

        m.catalog = 'idle';
        m.fetchSnap.mockRejectedValue(new UsHistoryUnavailable());
        await mount();
        expect(feedStatus()).toBe('unsupported');
        expect(byId('us-feed-unsupported')).toHaveLength(1);
    });

    it('收不到行情：串流 live、訂閱已登記、快照為空，10 秒內沒有 tick 或一檔 →「未收到美股行情：這個帳號或環境可能沒有美股行情」', async () => {
        m.fetchSnap.mockResolvedValue(null);
        await mount();
        expect(feedStatus()).toBe('connecting');
        await wait(US_FEED_GRACE_MS - 1);
        expect(byId('us-feed-no-data')).toHaveLength(0);
        await wait(1);
        expect(feedStatus()).toBe('no-data');
        expect(text(byId('us-feed-no-data')[0]!)).toContain('未收到美股行情：這個帳號或環境可能沒有美股行情');
    });

    it('有快照（休市的收盤快照）：10 秒後也不顯示「未收到美股行情」', async () => {
        await mount();
        await wait(US_FEED_GRACE_MS * 2);
        expect(feedStatus()).toBe('snapshot-only');
        expect(panelText()).not.toContain('未收到美股行情');
        expect(byId('us-feed-no-data')).toHaveLength(0);
    });

    it('收到即時成交後轉 live，說明消失', async () => {
        m.fetchSnap.mockResolvedValue(null);
        await mount();
        await wait(US_FEED_GRACE_MS);
        expect(feedStatus()).toBe('no-data');
        await act(async () => {
            recordUsTick({ key: 'US:AAPL', price: '191', session: 'Regular', freshness: 'Realtime', ts: Date.UTC(2026, 10, 27, 15, 0, 0), volume: 1, tickType: 1, updatesLast: true });
        });
        expect(feedStatus()).toBe('live');
        expect(byId('us-feed-no-data')).toHaveLength(0);
    });

    it('訂閱失敗：10 秒後 Tick／BidAsk 都沒有登記、本頁是串流擁有者 →「美股即時行情訂閱失敗，目前顯示快照（快照 16:59 美東）」', async () => {
        m.registered = new Set();
        await mount();
        expect(byId('us-feed-subscribe-failed')).toHaveLength(0);
        await wait(US_FEED_GRACE_MS);
        expect(feedStatus()).toBe('subscribe-failed');
        expect(text(byId('us-feed-subscribe-failed')[0]!)).toContain('美股即時行情訂閱失敗，目前顯示快照（快照 16:59 美東）');
        // 之後訂閱登記完成：下一次重看（5 秒）時說明消失
        m.registered = new Set(['US:AAPL:Tick']);
        await wait(5_000);
        expect(feedStatus()).toBe('snapshot-only');
    });

    it('非交易時段：資料的 session 優先（快照 AfterHours →「盤後」）；週末收盤「休市」；一般盤沒有徽章', async () => {
        await mount();
        expect(text(byId('us-session-badge')[0]!)).toBe('盤後');
        await act(async () => view!.unmount());

        m.clock = { phase: 'closed', date: '2026-11-30', lastPost: '2026-11-27' };
        await mount();
        expect(text(byId('us-session-badge')[0]!)).toBe('休市');
        await act(async () => view!.unmount());

        m.clock = { phase: 'regular', date: '2026-11-30', lastPost: '2026-11-27' };
        m.fetchSnap.mockResolvedValue({ ...snap(), session: 'Regular' });
        await mount();
        expect(byId('us-session-badge')).toHaveLength(0);
    });

    it('「重試」：重新 retain（下一次重試放掉上一份）、強制重抓快照、重新起算 10 秒', async () => {
        m.fetchSnap.mockResolvedValue(null);
        await mount();
        await wait(US_FEED_GRACE_MS);
        expect(m.retainContractQuotes).not.toHaveBeenCalled();
        expect(forceCalls()).toBe(0);

        await act(async () => { byId('us-feed-retry')[0]!.props.onClick(); });
        await settle();
        expect(m.retainContractQuotes).toHaveBeenCalledTimes(1);
        expect(m.retainContractQuotes).toHaveBeenLastCalledWith(contract);
        expect(forceCalls()).toBe(1);
        expect(byId('us-feed-no-data')).toHaveLength(0);
        await wait(US_FEED_GRACE_MS);
        expect(byId('us-feed-no-data')).toHaveLength(1);

        await act(async () => { byId('us-feed-retry')[0]!.props.onClick(); });
        await settle();
        expect(m.retainContractQuotes).toHaveBeenCalledTimes(2);
        expect(m.releases[0]).toHaveBeenCalledTimes(1);
        expect(m.releases[1]).not.toHaveBeenCalled();
        expect(forceCalls()).toBe(2);
    });
});

describe('usSnapTimeLabel', () => {
    it('快照時間轉美東 HH:MM（冬令 UTC−5、夏令 UTC−4）', () => {
        expect(usSnapTimeLabel(Date.UTC(2026, 10, 27, 21, 59, 41))).toBe('16:59 美東');
        expect(usSnapTimeLabel(Date.UTC(2026, 6, 1, 13, 30, 0))).toBe('09:30 美東');
        expect(usSnapTimeLabel(null)).toBeNull();
    });
});
