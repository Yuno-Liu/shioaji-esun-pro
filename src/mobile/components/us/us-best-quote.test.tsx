// 美股最佳一檔（第 3 期）：快照一檔墊底並標「快照一檔」、即時一檔較新時換掉快照、沒有資料顯示「—」、格子不可點（手機規格 S1）。
// 快照以 us-history fetchUsSnapshotShared 替身回傳真實樣本（AAPL 2026-11-27 盤後）；即時一檔以行情 store 替身送入。
// 不 retain：一檔只讀 store，訂閱由頁首 useQuote 持有。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import type { SseBidAsk } from '../../../lib/types/market';
import { parseUsSnapshotRow, type UsSnapshot } from '../../../lib/us/us-history';

const m = vi.hoisted(() => ({
    fetchSnap: vi.fn(),
    bidask: undefined as SseBidAsk | undefined,
    listeners: new Set<() => void>(),
    retainQuote: vi.fn(),
    retainContractQuotes: vi.fn(),
}));
vi.mock('../../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
}));
vi.mock('../../../lib/stream', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../lib/stream')>()),
    getQuote: (code: string) => (code === 'US:AAPL' && m.bidask ? { bidask: m.bidask } : undefined),
    subscribeQuoteStore: (_code: string, l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
vi.mock('../../../lib/quote-ownership', () => ({ retainQuote: m.retainQuote, retainContractQuotes: m.retainContractQuotes }));
vi.mock('../../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => ({ phase: 'post', date: '2026-11-27', lastPost: '2026-11-27' }) }));

import { usSpread, UsBestQuote } from './us-best-quote';

const contract = { code: 'AAPL', exchange: 'NASDAQ', security_type: 'STK', region: 'US', name: 'Apple', target_code: null } as unknown as ContractInfo;
/** 真實快照樣本（唯讀查詢，2026-11-27 AAPL 盤後；ts 是 UTC epoch ns） */
const SAMPLE = {
    region: 'US', ts: 1795816781211080000, trade_date: '2026-11-27', code: 'AAPL', exchange: 'NASDAQ', open: 358.44, high: 359.5, low: 355.64, close: 358.54,
    reference: 355.58000000000004, change_price: 2.96, change_rate: 0.83, total_volume: 22683824, yesterday_volume: 54285255,
    buy_price: 359.1, sell_price: 359.3, buy_volume: 2, sell_volume: 35, session: 'AfterHours', last_price: 359.2562, ext_close: 359.2894, ext_high: 359.38, ext_low: 358.0,
};
const snap = (): UsSnapshot => parseUsSnapshotRow(SAMPLE)!;

let view: ReactTestRenderer | undefined;
const byId = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const one = (id: string) => text(byId(id)[0]!);
async function settleUntil(pred: () => boolean, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    }
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.fetchSnap.mockReset().mockResolvedValue(snap());
    m.bidask = undefined;
    m.listeners.clear();
    m.retainQuote.mockReset();
    m.retainContractQuotes.mockReset();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股最佳一檔', () => {
    it('即時一檔到達前用快照墊底並標「快照一檔」；即時一檔較新時換成即時（標「最佳一檔」）', async () => {
        await act(async () => { view = create(createElement(UsBestQuote, { quoteKey: 'US:AAPL', contract })); });
        await settleUntil(() => one('us-book-source') === '快照一檔');
        expect(byId('us-book-source')[0]!.props['data-source']).toBe('snapshot');
        expect([one('us-book-bid-vol'), one('us-book-bid'), one('us-book-ask'), one('us-book-ask-vol')]).toEqual(['2', '359.10', '359.30', '35']);
        expect(one('us-book-spread')).toBe('價差 0.20');

        // 美東 17:05（快照是 16:59:41）：較新 → 換成即時一檔
        m.bidask = { code: 'US:AAPL', date: '2026-11-27', time: '17:05:00', bid_price: ['359.2'], bid_volume: [3], ask_price: ['359.25'], ask_volume: [4], intraday_odd: false, simtrade: false } as SseBidAsk;
        await act(async () => { m.listeners.forEach(l => l()); });
        expect(one('us-book-source')).toBe('最佳一檔');
        expect(byId('us-book-source')[0]!.props['data-source']).toBe('stream');
        expect([one('us-book-bid-vol'), one('us-book-bid'), one('us-book-ask'), one('us-book-ask-vol')]).toEqual(['3', '359.20', '359.25', '4']);
        expect(one('us-book-spread')).toBe('價差 0.05');
        // 只讀 store：不另外 retain
        expect(m.retainQuote).not.toHaveBeenCalled();
        expect(m.retainContractQuotes).not.toHaveBeenCalled();
    });

    it('沒有快照也沒有即時一檔：四格與價差都是「—」', async () => {
        m.fetchSnap.mockResolvedValue(null);
        await act(async () => { view = create(createElement(UsBestQuote, { quoteKey: 'US:AAPL', contract })); });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
        expect([one('us-book-bid-vol'), one('us-book-bid'), one('us-book-ask'), one('us-book-ask-vol')]).toEqual(['—', '—', '—', '—']);
        expect(one('us-book-spread')).toBe('價差 —');
    });

    it('手機規格 S1：一檔格是不可點的 div（沒有按鈕、連結、onClick 或 tabIndex）', async () => {
        await act(async () => { view = create(createElement(UsBestQuote, { quoteKey: 'US:AAPL', contract })); });
        await settleUntil(() => one('us-book-source') === '快照一檔');
        const hosts = byId('us-best-quote')[0]!.findAll(n => typeof n.type === 'string');
        expect(hosts.filter(n => n.type === 'button' || n.type === 'a' || n.type === 'input')).toHaveLength(0);
        expect(hosts.filter(n => n.props.onClick || n.props.onPointerDown || n.props.tabIndex !== undefined || n.props.role === 'button')).toHaveLength(0);
        for (const id of ['us-book-bid', 'us-book-ask']) expect(byId(id)[0]!.type).toBe('div');
    });

    it('usSpread：依價格小數位四捨五入；缺一邊或交叉回 null', () => {
        expect(usSpread(359.1, 359.3)).toBe(0.2);
        expect(usSpread(0.1234, 0.1240)).toBe(0.0006);
        expect(usSpread(undefined, 1)).toBeNull();
        expect(usSpread(2, 2)).toBeNull();
    });
});
