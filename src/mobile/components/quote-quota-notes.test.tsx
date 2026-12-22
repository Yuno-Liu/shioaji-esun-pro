// 每日查詢流量用完（#650，查詢回空、沒有錯誤）時各畫面的說明：台股明細、美股明細、排行、股期清單、美股行情狀態。
// 顯示流量說明（含恢復時間）而不是「沒有資料」、保留已有的資料、流量恢復後自動重查一次。圖表見 trade-chart.test.tsx。
import { createElement, type ReactElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    used: true,
    usageDown: false,
    fetchLastTicks: vi.fn(),
    fetchScanner: vi.fn(),
    fetchSnapshots: vi.fn(),
    fetchFutures: vi.fn(),
    loadUsTape: vi.fn(),
    ticks: new Set<(t: unknown) => void>(),
}));
vi.mock('../../lib/api', () => ({
    apiGet: async (path: string) => {
        if (path !== '/api/v1/auth/usage') return { code: [] };
        if (m.usageDown) throw new Error('offline');
        return { connections: 1, bytes: m.used ? 100 : 1, limit_bytes: 100, remaining_bytes: m.used ? 0 : 99 };
    },
    apiPost: async () => { throw new Error('不該呼叫'); },
}));
vi.mock('../../lib/shioaji', () => ({
    fetchLastTicks: m.fetchLastTicks,
    fetchScanner: m.fetchScanner,
    fetchSnapshots: m.fetchSnapshots,
    fetchFutures: m.fetchFutures,
}));
vi.mock('../../lib/us/us-tape', async importOriginal => ({ ...(await importOriginal<typeof import('../../lib/us/us-tape')>()), loadUsTapeHistory: m.loadUsTape }));
vi.mock('../../lib/contracts-cache', () => ({ getCachedContract: () => undefined, primeContract: vi.fn(), ensureContract: vi.fn(async () => undefined), useContract: () => undefined }));
vi.mock('../../lib/quote-ownership', () => ({ retainQuote: () => () => undefined, retainContractQuotes: () => () => undefined }));
vi.mock('../../lib/stream', () => ({
    onAnyTick: (fn: (t: unknown) => void) => { m.ticks.add(fn); return () => { m.ticks.delete(fn); }; },
    ensureStream: () => undefined, getQuote: () => undefined, subscribeQuoteStore: () => () => undefined, onContractEvent: () => () => undefined,
}));
vi.mock('../lib/mobile-store', () => ({ openTicket: vi.fn() }));

import { QUOTA_RECHECK_MS } from '../../lib/quote-quota';
import { resetFuturesListsForTest } from '../lib/futures-lists';
import { resetWatchPrefsForTest, setWatchSparklineEnabled } from '../lib/watch-prefs';
import { resetSortBasisForTest } from '../lib/watch-sort';
import { FuturesList } from './futures-list';
import { RANKING_CACHE_MS, RankingList, resetRankingForTest } from './ranking-list';
import { TickList } from './tick-list';
import { UsTickList } from './us/us-tick-list';

const USED = /今日 API 查詢流量已用完.*12\/\d+ 08:00 恢復/;
const stock = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', reference: 1000 } as unknown as ContractInfo;
const apple = { region: 'US', exchange: 'NASDAQ', code: 'AAPL', security_type: 'STK', target_code: null, name: 'Apple' } as unknown as ContractInfo;
const noTicks = { datetime: [], close: [], volume: [], tick_type: [], bid_price: [], bid_volume: [], ask_price: [], ask_volume: [] };
const someTicks = { ...noTicks, datetime: ['2026-12-23 09:00:01.000000'], close: [1000], volume: [3], tick_type: [1] };

let view: ReactTestRenderer | undefined;
let day = 0;
const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (el: ReactElement) => { await act(async () => { view = create(el); }); await settle(); };
const all = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const page = () => text(view!.root);
const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await settle(); };
/** 流量恢復，等下一次檢查 */
const recover = async () => { m.used = false; await wait(QUOTA_RECHECK_MS + 1_000); };

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    // 流量的答案會共用一段時間：每個測試往後一天（台北 10:00）
    vi.setSystemTime(Date.UTC(2026, 11, 1 + ++day, 2));
    m.used = true;
    m.usageDown = false;
    for (const f of [m.fetchLastTicks, m.fetchScanner, m.fetchSnapshots, m.fetchFutures, m.loadUsTape]) f.mockReset();
    resetRankingForTest();
    resetFuturesListsForTest();
    resetSortBasisForTest();
    resetWatchPrefsForTest();
    setWatchSparklineEnabled(false);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('台股明細', () => {
    it('空的歷史：顯示流量說明，不說「今日尚無成交」；恢復後自動重查一次', async () => {
        m.fetchLastTicks.mockResolvedValueOnce(noTicks).mockResolvedValue(someTicks);
        await mount(createElement(TickList, { code: '2330', contract: stock }));
        expect(text(all('tick-quota')[0]!)).toMatch(USED);
        expect(page()).not.toContain('今日尚無成交');
        await wait(QUOTA_RECHECK_MS + 1_000); // 還沒恢復
        expect(m.fetchLastTicks).toHaveBeenCalledTimes(1);
        await recover();
        expect(m.fetchLastTicks).toHaveBeenCalledTimes(2);
        expect(all('tick-quota')).toHaveLength(0);
        expect(view!.root.findAllByType('li')).toHaveLength(1);
    });

    it('即時成交照常列出，說明仍在；流量還有時照舊「今日尚無成交」；流量查不到時說明無法確認', async () => {
        m.fetchLastTicks.mockResolvedValue(noTicks);
        await mount(createElement(TickList, { code: '2330', contract: stock }));
        for (const fn of [...m.ticks]) fn({ code: '2330', date: '2026-12-23', time: '10:00:00', close: '1001', volume: 1, total_volume: 1, tick_type: 1 });
        await wait(200);
        expect(view!.root.findAllByType('li')).toHaveLength(1);
        expect(text(all('tick-quota')[0]!)).toMatch(USED);

        await act(async () => view!.unmount());
        m.used = false;
        await wait(120_000);
        await mount(createElement(TickList, { code: '2330', contract: stock }));
        expect(page()).toContain('今日尚無成交');

        await act(async () => view!.unmount());
        m.usageDown = true;
        await wait(120_000);
        await mount(createElement(TickList, { code: '2330', contract: stock }));
        expect(text(all('tick-quota')[0]!)).toContain('無法確認是否真的沒有資料');
    });
});

describe('美股明細', () => {
    it('空的歷史：顯示流量說明，恢復後自動重查一次', async () => {
        m.loadUsTape.mockResolvedValue([]);
        await mount(createElement(UsTickList, { quoteKey: 'US:AAPL', contract: apple }));
        expect(text(all('us-tick-quota')[0]!)).toMatch(USED);
        expect(all('us-tick-empty')).toHaveLength(0);
        await recover();
        expect(m.loadUsTape).toHaveBeenCalledTimes(2);
        expect(all('us-tick-quota')).toHaveLength(0);
        expect(all('us-tick-empty')).toHaveLength(1);
    });
});

describe('排行', () => {
    const item = { code: '2330', name: '台積電', date: '', close: 1000, open: 990, high: 1000, low: 990, change_price: 10, change_type: 2, average_price: 0, price_range: 10, rank_value: 0, total_volume: 1, total_amount: 1, volume_ratio: 1, yesterday_volume: 1, tick_type: 1, buy_price: 0, sell_price: 0 };
    const props = { watchedCodes: new Set<string>(), canAdd: true, onAdd: async () => undefined, onOpen: () => undefined };

    it('沒有名單：顯示流量說明，不說「目前沒有排行資料」；再用完一次仍會等恢復', async () => {
        m.fetchScanner.mockResolvedValue([]);
        await mount(createElement(RankingList, props));
        expect(text(all('ranking-error')[0]!)).toMatch(USED);
        expect(page()).not.toContain('排行讀取失敗');
        expect(all('ranking-empty')).toHaveLength(0);
        // 手動重試仍用完：說明還在
        await wait(61_000);
        await act(async () => { all('ranking-refresh')[0]!.props.onClick(); });
        await settle();
        expect(m.fetchScanner).toHaveBeenCalledTimes(2);
        expect(text(all('ranking-error')[0]!)).toMatch(USED);
        m.fetchScanner.mockResolvedValue([item]);
        await recover();
        expect(m.fetchScanner).toHaveBeenCalledTimes(3);
        expect(all('ranking-row')).toHaveLength(1);
        expect(all('ranking-error')).toHaveLength(0);
    });

    it('已有名單：保留，並顯示說明', async () => {
        m.fetchScanner.mockResolvedValueOnce([item]).mockResolvedValue([]);
        await mount(createElement(RankingList, props));
        await wait(RANKING_CACHE_MS + 1);
        await act(async () => { all('ranking-refresh')[0]!.props.onClick(); });
        await settle();
        expect(all('ranking-row')).toHaveLength(1);
        expect(text(all('ranking-error')[0]!)).toMatch(USED);
    });
});

describe('股期清單', () => {
    it('批次快照沒有查到：清單照列、上方顯示流量說明，恢復後補上價格', async () => {
        const fut = (code: string, target: string | null) => ({
            code, name: '台積電期貨 202612', security_type: 'FUT', exchange: 'TAIFEX', target_code: target, reference: 1000, limit_up: 1100, limit_down: 900,
            root: 'CDF', underlying_code: '2330', spec_kind: 'stock_fut', underlying_kind: 'S', multiplier: 2000, last_trading_date: '2099-12-31', category: '', update_date: '',
        });
        m.fetchFutures.mockResolvedValue([fut('CDFR1', 'CDFL6'), fut('CDFL6', null)]);
        m.fetchSnapshots.mockResolvedValueOnce([]).mockResolvedValue([{ code: 'CDFL6', close: 1010, change_price: 10, change_rate: 1 }]);
        await mount(createElement(FuturesList, { listId: 'fut:near', metric: 'pct', onCycleMetric: () => undefined, onOpen: () => undefined }));
        expect(all('futures-row')).toHaveLength(1);
        expect(text(all('futures-quota')[0]!)).toMatch(USED);
        await recover();
        expect(m.fetchSnapshots).toHaveBeenCalledTimes(2);
        expect(all('futures-quota')).toHaveLength(0);
        expect(text(all('futures-price')[0]!)).toBe('1,010');
    });
});
