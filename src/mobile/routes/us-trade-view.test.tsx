// 美股交易頁的合約、行情訂閱與回前景（真的 contracts-cache 與 useQuote；網路層 apiGet、行情 store 與快照以替身取代）：
// - 合約不在快取：只查這一檔的商品資訊（…/AAPL/info?region=US），不下載整份美股清單（contracts?security_type=STK&region=US）。
// - 行情訂閱（retainContractQuotes）等合約就緒才開始；第一次載入失敗、按「重試」成功後也會訂閱。
// - 回前景（ResumeGate resumeSeq 改變）：強制重抓快照（force），畫面換成較新的那筆。
import { createElement, useSyncExternalStore } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsSnapshot } from '../../lib/us/us-history';

const LIST_PATH = '/api/v1/data/contracts?security_type=STK&region=US';
const D = '2026-11-24';
const PREV = '2026-11-23';

const m = vi.hoisted(() => ({
    apiGet: vi.fn(),
    infoFails: new Map<string, number>(),
    retained: [] as string[],
    fetchSnap: vi.fn(),
    resume: { seq: 0, listeners: new Set<() => void>() },
}));

// 美股沒有「我的成交」標記
vi.mock('../components/chart-fills', () => ({ ChartFills: () => null }));
vi.mock('../../lib/api', () => ({ apiGet: m.apiGet }));
vi.mock('../../lib/stream', () => ({
    ensureStream: () => undefined,
    getQuote: () => undefined,
    subscribeQuoteStore: () => () => undefined,
    registerCodeAlias: () => undefined,
    getStreamStatus: () => 'live',
    subscribeStatusStore: () => () => undefined,
}));
vi.mock('../../lib/quote-ownership', () => ({
    retainContractQuotes: (c: { code: string; region?: string }) => {
        m.retained.push(`${c.region === 'US' ? 'US:' : ''}${c.code}`);
        return () => undefined;
    },
}));
vi.mock('../../lib/shioaji', () => ({ resolveContract: vi.fn(async () => { throw new Error('不應查台股合約'); }) }));
vi.mock('../../lib/us/us-history', async importOriginal => ({
    ...(await importOriginal<typeof import('../../lib/us/us-history')>()),
    fetchUsSnapshotShared: m.fetchSnap,
}));
vi.mock('../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => ({ phase: 'regular', date: D, lastPost: PREV }) }));
vi.mock('../hooks/use-resume-gate', () => ({
    useResumeGate: () => ({
        resumeSeq: useSyncExternalStore(
            l => { m.resume.listeners.add(l); return () => { m.resume.listeners.delete(l); }; },
            () => m.resume.seq,
        ),
    }),
}));
vi.mock('../lib/mobile-store', async importOriginal => ({
    ...(await importOriginal<typeof import('../lib/mobile-store')>()),
    setCurrentCode: vi.fn(),
}));

import { UsTradeView } from './us-trade-view';

const info = (code: string) => ({ code, security_type: 'STK', region: 'US', exchange: 'NASDAQ', name: `${code} Inc.`, reference: '190', reference_date: PREV });
const snapshot = (over: Partial<UsSnapshot>): UsSnapshot => ({
    code: 'NVDA', exchange: 'NASDAQ', ts: Date.UTC(2026, 10, 24, 15, 0, 0), tradeDate: D, open: 189, high: 192, low: 188, close: 191,
    reference: 190, changePrice: 1, changeRate: 0.53, totalVolume: 1000, buyPrice: null, sellPrice: null, buyVolume: null, sellVolume: null,
    session: 'Regular', lastPrice: 191, ...over,
});

const data = new Map<string, string>();
let view: ReactTestRenderer | undefined;
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
async function settleUntil(pred: () => boolean, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
}
async function render(code: string) {
    await act(async () => { view = create(createElement(UsTradeView, { code })); });
}
const paths = () => m.apiGet.mock.calls.map(c => c[0] as string);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    data.clear();
    m.retained.length = 0;
    m.infoFails.clear();
    m.apiGet.mockReset().mockImplementation(async (path: string) => {
        if (path === LIST_PATH) throw new Error('清單不應被下載');
        const hit = /^\/api\/v1\/data\/contracts\/([A-Z0-9.-]+)\/info\?region=US$/.exec(path);
        if (!hit) throw new Error(`未預期的請求 ${path}`);
        const left = m.infoFails.get(hit[1]!) ?? 0;
        if (left > 0) {
            m.infoFails.set(hit[1]!, left - 1);
            throw new Error('暫時斷線');
        }
        return info(hit[1]!);
    });
    m.fetchSnap.mockReset().mockResolvedValue(null);
    m.resume.seq = 0;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('美股交易頁：合約與行情', () => {
    it('合約不在快取：只查商品資訊、不下載整份美股清單；合約就緒後才訂閱行情', async () => {
        await render('US:AAPL');
        await settleUntil(() => all('us-trade-exchange').length > 0 && m.retained.length > 0);
        expect(textOf(all('us-trade-exchange')[0]!)).toBe('NASDAQ');
        expect(textOf(view!.root.findByType('h1'))).toBe('AAPL AAPL Inc.');
        expect(paths().filter(p => p !== '/api/v1/auth/usage')).toEqual(['/api/v1/data/contracts/AAPL/info?region=US']);
        expect(paths()).not.toContain(LIST_PATH);
        expect(m.retained).toEqual(['US:AAPL']);
    });

    it('商品資訊第一次失敗：顯示重試、不訂閱；按「重試」成功後才訂閱行情（US:MSFT）', async () => {
        m.infoFails.set('MSFT', 1);
        await render('US:MSFT');
        await settleUntil(() => all('us-trade-retry').length > 0);
        expect(all('us-trade-retry')).toHaveLength(1);
        expect(m.retained).toEqual([]);
        await act(async () => { all('us-trade-retry')[0]!.props.onClick(); });
        await settleUntil(() => m.retained.length > 0);
        expect(m.retained).toEqual(['US:MSFT']);
        expect(all('us-trade-retry')).toHaveLength(0);
        expect(paths()).not.toContain(LIST_PATH);
    });

    it('回前景（resumeSeq 改變）：強制重抓快照，畫面換成較新的那筆；較舊的不蓋掉', async () => {
        m.fetchSnap.mockResolvedValue(snapshot({}));
        await render('US:NVDA');
        await settleUntil(() => all('us-trade-last').length > 0 && textOf(all('us-trade-last')[0]!) === '191.00');
        expect(textOf(all('us-trade-last')[0]!)).toBe('191.00');
        const before = m.fetchSnap.mock.calls.length;

        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 20, 30, 0), close: 195, changePrice: 5, changeRate: 2.63 }));
        await act(async () => { m.resume.seq = 1; m.resume.listeners.forEach(l => l()); });
        await settleUntil(() => textOf(all('us-trade-last')[0]!) === '195.00');
        expect(textOf(all('us-trade-last')[0]!)).toBe('195.00');
        const resumeCalls = m.fetchSnap.mock.calls.slice(before);
        expect(resumeCalls).toHaveLength(1);
        expect(resumeCalls[0]![0]).toMatchObject({ code: 'NVDA', exchange: 'NASDAQ' });
        expect(resumeCalls[0]![2]).toEqual({ force: true });

        // 再次回前景但伺服器回較舊的快照：維持較新的 195.00
        m.fetchSnap.mockResolvedValue(snapshot({ ts: Date.UTC(2026, 10, 24, 14, 0, 0), close: 180 }));
        await act(async () => { m.resume.seq = 2; m.resume.listeners.forEach(l => l()); });
        await settleUntil(() => m.fetchSnap.mock.calls.length > before + 1);
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        expect(textOf(all('us-trade-last')[0]!)).toBe('195.00');
    });
});
