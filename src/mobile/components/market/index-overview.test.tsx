// 大盤（以真的 lib/index-components，只替換 HTTP、SSE 與行情訂閱）：
// - 只在前景、只為目前顯示的指數訂閱 2 條貢獻排行；切換、退到背景、卸載就退訂。
// - 指數、家數、成交金額、拉抬與壓低前 8 檔；點股票只開交易頁。
// - 沒有資料不顯示 0；兩個交易日不混在一起；開盤中太久沒更新會說明。
// - 收盤後：盤中留下的成分股、家數說明不是收盤結果；只有前一天的成分股時說明原因與怎麼重新讀取。
// - 訂閱失敗、整份查詢失敗、額度用完（今天或前幾天的事）：說明原因；重試之後離開仍然全部退訂。
// - 行情很密時限制重繪。
import { createElement, Profiler } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    quotes: new Map<string, unknown>(),
    quoteListeners: new Set<() => void>(),
    handlers: new Map<string, (raw: string) => void>(),
    retained: [] as string[],
    released: [] as string[],
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    fetchIc: vi.fn(),
    fetchSnapshots: vi.fn(),
    navigate: vi.fn(),
    openTicket: vi.fn(),
}));

vi.mock('../../../lib/stream', () => ({
    ensureStream: () => undefined,
    getQuote: (code: string) => m.quotes.get(code),
    subscribeQuoteStore: (_code: string, l: () => void) => { m.quoteListeners.add(l); return () => { m.quoteListeners.delete(l); }; },
    onStreamEvent: (type: string, handler: (raw: string) => void) => { m.handlers.set(type, handler); return () => m.handlers.delete(type); },
    streamConnectionEpoch: () => 0,
    onAnyTick: () => () => undefined,
}));
vi.mock('../../../lib/quote-ownership', () => ({
    retainQuote: () => () => undefined,
    retainContractQuotes: (c: { code: string }) => { m.retained.push(c.code); return () => { m.released.push(c.code); }; },
}));
vi.mock('../../../lib/shioaji', () => ({
    fetchIndexComponents: m.fetchIc,
    subscribeIndexComponents: m.subscribe,
    unsubscribeIndexComponents: m.unsubscribe,
    fetchSnapshots: m.fetchSnapshots,
}));
vi.mock('../../../lib/quote-quota', () => ({ checkQuoteQuota: async () => 'ok', onQuotaReset: () => () => undefined }));
vi.mock('../../lib/contract-names', async importOriginal => ({ ...(await importOriginal<Record<string, unknown>>()), useVisibleRowName: (_r: unknown, _t: unknown, _f: unknown, _c: string, known: string | null) => known }));
vi.mock('../quote-row', () => ({ FALLBACK_VISIBLE_ROWS: 8, useVisibilityTracker: () => null }));
vi.mock('./signal-model', () => ({ signalName: (code: string) => (code === '2330' ? '台積電' : null) }));
vi.mock('../../lib/hash-router', () => ({ navigate: m.navigate }));
vi.mock('../../lib/mobile-store', () => ({ openTicket: m.openTicket }));

let view: ReactTestRenderer | undefined;
let doc: EventTarget & { visibilityState: string };
let storage: Map<string, string>;

const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');
const all = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const one = (id: string) => { const found = all(id); expect(found, id).toHaveLength(1); return found[0]!; };
const press = (id: string) => act(async () => one(id).props.onClick());

async function settle(ms = 0) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}
async function mount(which: 'overview' | 'trade' = 'overview', code = 'IX0001') {
    const { IndexOverview, IndexPanel } = await import('./index-overview');
    const { WATCH_INDICES } = await import('../watch-index-strip');
    await act(async () => {
        view = create(which === 'overview'
            ? createElement(IndexOverview)
            : createElement(IndexPanel, { index: WATCH_INDICES.find(i => i.contract.code === code)!, showValue: false }));
    });
    await settle();
}
async function visible(state: 'visible' | 'hidden') {
    doc.visibilityState = state;
    await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); });
    await settle();
}

const quote = (over: Record<string, unknown> = {}) => ({
    code: 'IX0001', exchange: 'TSE', date: '2026/12/24', time: '10:31:05.000000', reference: '23000', close: '23115.5',
    amount_sum: '215000000000', raise_count: 625, flat_count: 80, fall_count: 295, limit_up_count: 12, limit_down_count: 0, estimate_amount_sum: '430000000000', ...over,
});
const setQuote = (code: string, index: Record<string, unknown>) => act(async () => { m.quotes.set(code, { index }); m.quoteListeners.forEach(l => l()); });

const entry = (code: string, points: string) => ({
    contract: { code }, category: '24', price: '100', reference: '99', price_chg: '1', pct_chg: Number(points) > 0 ? '1.01' : '-0.52', points,
    reference_weight_ppm: 10_000, total_amount: 1, amount_share_bps: 1, price_source: 'trade', trading_status: 'active', data_status: 'live',
});
const snapshotOf = (code: string, over: Record<string, unknown> = {}) => ({
    contract: { code }, date: '2026-12-24', time: '10:31:00', calculated_at: '2026-12-24T10:31:00+08:00', reference_date: '2026-12-23',
    market_phase: 'continuous_trading', refresh_state: 'ready', simtrade: false, total_amount: 1, groups: [],
    entries: [
        ...Array.from({ length: 10 }, (_, i) => entry(i === 0 ? '2330' : String(3000 + i), String(50 - i))),
        ...Array.from({ length: 10 }, (_, i) => entry(String(4000 + i), String(-20 + i))),
    ],
    ...over,
});
const subs = (fn = m.subscribe) => fn.mock.calls.map(([c, body]) => `${(c as { code: string }).code}:${(body as { order: string; limit: number }).order}:${(body as { limit: number }).limit}`);

// 第一次載入要轉譯整串模組：放在這裡，不算進第一個測試的時間
beforeAll(async () => { await import('./index-overview'); }, 60_000);

beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-24T10:31:10+08:00'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', doc);
    storage = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } });
    m.quotes.clear();
    m.quoteListeners.clear();
    m.handlers.clear();
    m.retained.length = 0;
    m.released.length = 0;
    m.subscribe.mockReset().mockResolvedValue({ success: true });
    m.unsubscribe.mockReset().mockResolvedValue({ success: true });
    m.fetchIc.mockReset().mockImplementation(async (c: { code: string }) => snapshotOf(c.code));
    m.fetchSnapshots.mockReset().mockResolvedValue([]);
    m.navigate.mockReset();
    m.openTicket.mockReset();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('盤中', () => {
    it('指數、家數、成交金額與資料時間；拉抬、壓低各前 8 檔；點股票只開交易頁', async () => {
        m.quotes.set('IX0001', { index: quote() });
        await mount();
        expect(textOf(one('overview-value'))).toBe('23,115.50');
        expect(textOf(one('overview-change'))).toBe('▲+115.50+0.50%');
        expect(textOf(one('overview-amount'))).toBe('2,150 億');
        expect(textOf(one('overview-estimate'))).toBe('4,300 億');
        expect(textOf(one('overview-figures'))).toContain('12/24 10:31:05');
        expect(['limit-up', 'up', 'flat', 'down', 'limit-down'].map(k => textOf(one(`overview-${k}`)))).toEqual(['12', '625', '80', '295', '0']);
        expect(textOf(one('overview-breadth'))).toContain('上漲 62.5%平盤 8.0%下跌 29.5%');
        const codes = (id: string) => one(id).findAll(n => n.type === 'button').map(n => n.props['data-code']);
        expect(codes('overview-lift')).toEqual(['2330', '3001', '3002', '3003', '3004', '3005', '3006', '3007']);
        expect(codes('overview-drag')).toEqual(['4000', '4001', '4002', '4003', '4004', '4005', '4006', '4007']);
        expect(textOf(one('overview-lift'))).toContain('（12/24 10:31:00）');
        const first = all('overview-stock')[0]!;
        expect(first.props['aria-label']).toBe('台積電 2330，影響指數 +50.00 點，漲跌幅 +1.01%，開啟交易頁');
        expect(all('overview-old-day')).toHaveLength(0);
        expect(all('overview-quiet')).toHaveLength(0);
        for (const b of view!.root.findAll(n => n.type === 'button')) expect(textOf(b)).not.toMatch(/買進|賣出|下單|送出/);
        await act(async () => first.props.onClick());
        expect(m.navigate.mock.calls).toEqual([[{ name: 'trade', code: '2330' }]]);
        expect(m.openTicket).not.toHaveBeenCalled();
    });

    it('點股票：把那一段畫面上的順序交給上一檔／下一檔', async () => {
        await mount('trade', 'IX0043');
        const { symbolListFor } = await import('../../lib/symbol-list');
        const tap = (code: string) => act(async () => all('overview-stock').find(n => n.props['data-code'] === code)!.props.onClick());
        await tap('2330');
        expect(symbolListFor('2330')).toEqual({
            title: '拉抬櫃買最多', current: '2330',
            entries: [{ key: '2330', name: '台積電' }, ...['3001', '3002', '3003', '3004', '3005', '3006', '3007'].map(key => ({ key }))],
        });
        await tap('4002');
        expect(symbolListFor('4002')).toMatchObject({ title: '壓低櫃買最多', entries: ['4000', '4001', '4002', '4003', '4004', '4005', '4006', '4007'].map(key => ({ key })) });
        expect(m.navigate.mock.calls.map(c => c[0].code)).toEqual(['2330', '4002']);
    });

    it('只訂目前顯示的指數；切換、退到背景、卸載就退訂；整份查詢每個指數只有一次', async () => {
        await mount();
        expect(subs()).toEqual(['IX0001:positive_desc:25', 'IX0001:negative_asc:25']);
        expect(m.retained).toEqual(['IX0001']);
        await press('overview-index-IX0043');
        await settle();
        expect(subs().slice(2)).toEqual(['IX0043:positive_desc:25', 'IX0043:negative_asc:25']);
        expect(subs(m.unsubscribe)).toEqual(['IX0001:positive_desc:25', 'IX0001:negative_asc:25']);
        expect(m.released).toEqual(['IX0001']);
        expect(one('index-overview').props['data-index']).toBe('IX0043');

        await visible('hidden');
        expect(m.unsubscribe).toHaveBeenCalledTimes(4);
        expect(m.released).toEqual(['IX0001', 'IX0043']);
        await visible('visible');
        expect(m.subscribe).toHaveBeenCalledTimes(6);
        await act(async () => view!.unmount());
        view = undefined;
        expect(m.unsubscribe).toHaveBeenCalledTimes(6);
        expect(m.fetchIc.mock.calls.map(([c]) => (c as { code: string }).code)).toEqual(['IX0001', 'IX0043']);
        expect(m.fetchSnapshots).toHaveBeenCalledTimes(1);

        // 從股票交易頁返回：仍是剛才看的指數
        await mount();
        expect(one('index-overview').props['data-index']).toBe('IX0043');
    });

    it('在背景掛載：不訂閱、不查詢', async () => {
        doc.visibilityState = 'hidden';
        await mount();
        expect(m.subscribe).not.toHaveBeenCalled();
        expect(m.fetchIc).not.toHaveBeenCalled();
        expect(m.fetchSnapshots).not.toHaveBeenCalled();
        expect(m.retained).toEqual([]);
    });

    it('超過 1 分鐘沒有新資料：說明不是現在的數字', async () => {
        m.quotes.set('IX0001', { index: quote() });
        await mount();
        await settle(75_000);
        expect(textOf(one('overview-quiet'))).toContain('最舊 10:31:00');
        // 收盤後改說不是收盤結果，不能什麼都不說
        vi.setSystemTime(new Date('2026-12-24T14:00:00+08:00'));
        await settle(15_000);
        expect(all('overview-quiet')).toHaveLength(0);
        expect(textOf(one('overview-unclosed'))).toContain('不是收盤結果：指數 10:31:05、漲跌家數 10:31:05、成分股 10:31:00。');
    });

    it('每秒 20 筆行情：1 秒最多重繪 3 次，最後顯示最新的', async () => {
        m.quotes.set('IX0001', { index: quote() });
        const { IndexPanel } = await import('./index-overview');
        const { WATCH_INDICES } = await import('../watch-index-strip');
        let renders = 0;
        await act(async () => { view = create(createElement(Profiler, { id: 'x', onRender: () => { renders += 1; } }, createElement(IndexPanel, { index: WATCH_INDICES[0]!, showValue: true }))); });
        await settle(1_000);
        renders = 0;
        for (let i = 1; i <= 20; i++) {
            await setQuote('IX0001', quote({ close: String(23000 + i) }));
            await settle(50);
        }
        expect(renders).toBeLessThanOrEqual(3);
        await settle(500);
        expect(textOf(one('overview-value'))).toBe('23,020.00');
    });
});

describe('沒有資料、不同交易日', () => {
    it('什麼都還沒有：不顯示任何數字', async () => {
        m.fetchIc.mockReturnValue(new Promise(() => undefined));
        await mount();
        expect(textOf(one('overview-empty'))).toBe('加權資料讀取中…');
        expect(all('overview-value')).toHaveLength(0);
        expect(textOf(one('index-overview'))).not.toMatch(/\b0\b/);
    });

    it('開盤前（家數全 0、指數是昨收）：顯示前一天的並說明，不顯示 0', async () => {
        vi.setSystemTime(new Date('2026-12-24T08:50:00+08:00'));
        m.quotes.set('IX0001', { index: quote({ time: '08:50:00', close: '22900', raise_count: 0, flat_count: 0, fall_count: 0, limit_up_count: 0, amount_sum: '0' }) });
        m.fetchSnapshots.mockResolvedValue([{ code: 'IX0001', datetime: '2026-12-23T13:33:00', close: 22900, change_price: -50, total_amount: 3e11 }]);
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { date: '2026-12-23', calculated_at: '2026-12-23T13:33:10+08:00', market_phase: 'closed' }));
        await mount();
        expect(textOf(one('overview-old-day'))).toBe('今天（12/24）還沒有新資料，下面是 12/23 的。');
        expect(textOf(one('overview-figures'))).toContain('12/23 13:33:00');
        expect(textOf(one('overview-breadth'))).toContain('沒有收到 12/23 的收盤家數');
        expect(all('overview-ratio')).toHaveLength(0);
    });

    it('成分股已是今天、指數還是昨天：昨天的指數不放在一起', async () => {
        m.fetchSnapshots.mockResolvedValue([{ code: 'IX0001', datetime: '2026-12-23T13:33:00', close: 22900, change_price: -50, total_amount: 3e11 }]);
        await mount();
        expect(textOf(one('overview-figures'))).toContain('12/24 還沒有資料');
        expect(textOf(one('overview-value'))).toBe('—');
        expect(textOf(one('overview-amount'))).toBe('—');
        expect(textOf(one('index-overview'))).not.toContain('22,900');
    });

    it('收盤後才開：家數用同一天收盤時存下的；不同天的不用', async () => {
        vi.setSystemTime(new Date('2026-12-24T15:00:00+08:00'));
        m.fetchSnapshots.mockResolvedValue([{ code: 'IX0001', datetime: '2026-12-24T13:33:00', close: 23200, change_price: 200, total_amount: 4e11 }]);
        storage.set('sj-index-close:IX0001', JSON.stringify(quote({ time: '13:33:00', raise_count: 700 })));
        await mount();
        expect(textOf(one('overview-up'))).toBe('700');
        expect(textOf(one('overview-breadth'))).toContain('12/24 13:33:00');
        expect(all('overview-estimate')).toHaveLength(0);

        await act(async () => view!.unmount());
        storage.set('sj-index-close:IX0001', JSON.stringify(quote({ date: '2026/12/23', time: '13:33:00' })));
        await mount();
        expect(textOf(one('overview-breadth'))).toContain('沒有收到 12/24 的收盤家數');
    });

    const closeSnapshot = { code: 'IX0001', datetime: '2026-12-24T13:33:00', close: 23200, change_price: 200, total_amount: 4e11 };

    it('早上在產業流向讀過成分股、收盤後才第一次開大盤：說明是 09:05 的、不是收盤結果', async () => {
        vi.setSystemTime(new Date('2026-12-24T09:05:10+08:00'));
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { calculated_at: '2026-12-24T09:05:00+08:00' }));
        const { retainIndexComponents } = await import('../../../lib/index-components');
        const { GM_WPERF, IC_INDICES } = await import('../../../lib/sector-flow-ic');
        await act(async () => { retainIndexComponents(IC_INDICES.IX0001, GM_WPERF)(); });
        await settle();
        vi.setSystemTime(new Date('2026-12-24T14:30:00+08:00'));
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        m.quotes.set('IX0001', { index: quote({ time: '09:05:05' }) });
        await mount();
        expect(textOf(one('overview-figures'))).toContain('12/24 13:33:00');
        expect(textOf(one('overview-lift'))).toContain('12/24 09:05:00');
        const note = textOf(one('overview-unclosed'));
        expect(note).toContain('不是收盤結果：漲跌家數 09:05:05、成分股 09:05:00。');
        expect(note).toContain('把 App 完全關閉再開啟');
        expect(m.fetchIc).toHaveBeenCalledTimes(1);

        // 隔天開盤前仍然要說
        vi.setSystemTime(new Date('2026-12-25T08:30:00+08:00'));
        await settle(15_000);
        expect(all('overview-old-day')).toHaveLength(1);
        expect(textOf(one('overview-unclosed'))).toContain('成分股 09:05:00');
    });

    it('成分股是 13:30 的收盤結果、指數是 13:33：不說成盤中資料，也不說比指數早；家數較早仍然要說', async () => {
        vi.setSystemTime(new Date('2026-12-24T14:30:00+08:00'));
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { calculated_at: '2026-12-24T13:30:00+08:00', market_phase: 'closed' }));
        await mount();
        expect(textOf(one('overview-lift'))).toContain('12/24 13:30:00');
        expect(all('overview-unclosed')).toHaveLength(0);
        expect(all('overview-behind')).toHaveLength(0);

        // 13:35 以前：家數 13:31、指數 13:33
        vi.setSystemTime(new Date('2026-12-24T13:34:00+08:00'));
        await setQuote('IX0001', quote({ time: '13:31:00' }));
        await settle(500);
        expect(textOf(one('overview-behind'))).toBe('這些資料比指數（13:33:00）早：漲跌家數 13:31:00。');
    });

    it('收盤後才查（伺服器寫 00:00:01、試撮，2026-12-24 實測）：標成收盤，不說不是收盤結果', async () => {
        vi.setSystemTime(new Date('2026-12-25T00:57:00+08:00'));
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { time: '00:00:01', calculated_at: '2026-12-24T00:00:01+08:00', market_phase: 'closed', simtrade: true }));
        await mount();
        expect(textOf(one('overview-lift'))).toContain('（12/24 收盤）');
        expect(textOf(one('overview-lift'))).not.toContain('試撮');
        expect(all('overview-stock')).toHaveLength(16);
        expect(all('overview-unclosed')).toHaveLength(0);
        expect(all('overview-behind')).toHaveLength(0);
        expect(textOf(one('overview-breadth'))).toContain('沒有收到 12/24 的收盤家數：要在 13:33 收盤時開著 App 才會留下');
    });

    it('開盤前查到、留到收盤後才再看：仍然說不是收盤結果', async () => {
        vi.setSystemTime(new Date('2026-12-24T08:00:00+08:00'));
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { time: '00:00:01', calculated_at: '2026-12-24T00:00:01+08:00', market_phase: 'closed', simtrade: true }));
        await mount();
        await visible('hidden');
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        vi.setSystemTime(new Date('2026-12-24T15:00:00+08:00'));
        await visible('visible');
        expect(textOf(one('overview-unclosed'))).toContain('成分股 00:00:01');
    });

    it('開盤前送出查詢、App 暫停到收盤後才收到回應：不標成收盤', async () => {
        vi.setSystemTime(new Date('2026-12-24T08:00:00+08:00'));
        let answer: (v: unknown) => void = () => undefined;
        m.fetchIc.mockImplementation(() => new Promise(r => { answer = r; }));
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        await mount();
        vi.setSystemTime(new Date('2026-12-24T14:00:00+08:00'));
        await act(async () => { answer(snapshotOf('IX0001', { time: '00:00:01', calculated_at: '2026-12-24T00:00:01+08:00', market_phase: 'closed', simtrade: true })); });
        await settle(500);
        expect(textOf(one('overview-lift'))).toContain('12/24 00:00:01，試撮');
        expect(textOf(one('overview-unclosed'))).toContain('成分股 00:00:01');
    });

    it('盤中（手機時鐘稍慢）成分股比指數早超過 1 分鐘：仍然要說', async () => {
        vi.setSystemTime(new Date('2026-12-24T10:31:20+08:00'));
        m.quotes.set('IX0001', { index: quote({ time: '10:32:00' }) });
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { calculated_at: '2026-12-24T10:30:30+08:00' }));
        await mount();
        expect(all('overview-quiet')).toHaveLength(0);
        expect(textOf(one('overview-behind'))).toBe('這些資料比指數（10:32:00）早：成分股 10:30:30。');
    });

    it('App 從前一天留到今天收盤後才開：說明沒有收到今天的成分股、要重新開啟才會讀取', async () => {
        vi.setSystemTime(new Date('2026-12-23T14:00:00+08:00'));
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { date: '2026-12-23', calculated_at: '2026-12-23T13:30:00+08:00', market_phase: 'closed' }));
        m.fetchSnapshots.mockResolvedValue([{ ...closeSnapshot, datetime: '2026-12-23T13:33:00' }]);
        await mount();
        expect(all('overview-stock')).toHaveLength(16);
        await visible('hidden');
        m.fetchSnapshots.mockResolvedValue([closeSnapshot]);
        vi.setSystemTime(new Date('2026-12-24T15:00:00+08:00'));
        await visible('visible');
        expect(textOf(one('overview-figures'))).toContain('12/24 13:33:00');
        expect(all('overview-stock')).toHaveLength(0);
        const text = textOf(one('overview-no-stocks'));
        expect(text).toContain('沒有收到 12/24 的成分股資料。手機裡只有 12/23 的，不放在一起顯示。');
        expect(text).toContain('把 App 完全關閉再開啟');
        expect(text).not.toContain('還沒有');
        expect(m.fetchIc).toHaveBeenCalledTimes(1);
    });

    it('試撮的貢獻標示試撮', async () => {
        m.fetchIc.mockImplementation(async () => snapshotOf('IX0001', { calculated_at: '2026-12-24T08:40:00+08:00', simtrade: true }));
        await mount();
        expect(textOf(one('overview-lift'))).toContain('08:40:00，試撮');
    });
});

describe('失敗', () => {
    it('訂閱失敗：說明並可重試；重試成功後離開仍全部退訂', async () => {
        m.subscribe.mockRejectedValue(new Error('boom'));
        await mount();
        expect(textOf(one('overview-error'))).toContain('下面的股票不會更新');
        m.subscribe.mockResolvedValue({ success: true });
        await press('overview-retry');
        await settle();
        expect(all('overview-error')).toHaveLength(0);
        await act(async () => view!.unmount());
        view = undefined;
        expect(m.unsubscribe).toHaveBeenCalledTimes(4);
        expect(m.fetchIc).toHaveBeenCalledTimes(1);
    });

    it('整份查詢失敗：60 秒內重新進入不自動再查，按重試才查', async () => {
        m.fetchIc.mockRejectedValue(new Error('400 bad'));
        await mount();
        expect(textOf(one('overview-error'))).toContain('成分股資料讀取失敗');
        expect(textOf(one('overview-empty'))).toBe('還沒有加權的資料');
        await act(async () => view!.unmount());
        await mount();
        expect(m.fetchIc).toHaveBeenCalledTimes(1);
        m.fetchIc.mockImplementation(async (c: { code: string }) => snapshotOf(c.code));
        await press('overview-retry');
        await settle();
        expect(m.fetchIc).toHaveBeenCalledTimes(2);
        expect(all('overview-stock')).toHaveLength(16);
    });

    it('今天的查詢額度用完：說明原因，沒有重試', async () => {
        m.fetchIc.mockRejectedValue(new Error('429 quota'));
        m.quotes.set('IX0001', { index: quote() });
        await mount();
        expect(textOf(one('overview-quota'))).toBe('今天的查詢額度用完了，成分股要等盤中收到即時資料才會更新。');
        expect(all('overview-retry')).toHaveLength(0);
        expect(textOf(one('overview-no-stocks'))).toContain('12/24 還沒有成分股資料');
        expect(textOf(one('overview-up'))).toBe('625');
        // 同一天收盤後：額度還沒恢復，重新開啟也沒有用
        vi.setSystemTime(new Date('2026-12-24T15:00:00+08:00'));
        await settle(15_000);
        expect(textOf(one('overview-quota'))).toContain('今天的查詢額度用完了');
        expect(textOf(one('index-overview'))).not.toContain('完全關閉');
    });

    const close = (day: string) => ({ code: 'IX0001', datetime: `${day}T13:33:00`, close: 23200, change_price: 200, total_amount: 4e11 });
    /** 12/23 14:10 額度用完，App 退到背景一直留著，到 at 才再打開 */
    async function quotaThenReopen(at: string, snapshots: unknown[]) {
        vi.setSystemTime(new Date('2026-12-23T14:10:00+08:00'));
        m.fetchIc.mockRejectedValue(new Error('429 quota'));
        m.fetchSnapshots.mockResolvedValue(snapshots.length ? [close('2026-12-23')] : []);
        await mount();
        expect(textOf(one('overview-quota'))).toContain('今天的查詢額度用完了');
        await visible('hidden');
        m.fetchSnapshots.mockResolvedValue(snapshots);
        vi.setSystemTime(new Date(at));
        await visible('visible');
    }

    it('前一天額度用完、今天收盤後才再打開：說明是前一天的事、重新開啟才會讀取，不說成今天用完', async () => {
        await quotaThenReopen('2026-12-24T15:00:00+08:00', [close('2026-12-24')]);
        expect(textOf(one('overview-figures'))).toContain('12/24 13:33:00');
        expect(textOf(one('overview-quota'))).toBe('12/23 14:10 查詢成分股時額度用完了，之後沒有再查詢。');
        const text = textOf(one('overview-no-stocks'));
        expect(text).toContain('沒有收到 12/24 的成分股資料。');
        expect(text).toContain('把 App 完全關閉再開啟');
        expect(m.fetchIc).toHaveBeenCalledTimes(1);
    });

    it('前一天額度用完、今天什麼資料都還沒有：收盤後同樣說明怎麼重新讀取', async () => {
        await quotaThenReopen('2026-12-24T15:00:00+08:00', []);
        expect(all('overview-empty')).toHaveLength(1);
        expect(textOf(one('overview-quota'))).toMatch(/^12\/23 14:10 .*把 App 完全關閉再開啟/);
    });

    it('過了午夜、08:00 額度恢復以前：寫出日期，不建議重新開啟', async () => {
        await quotaThenReopen('2026-12-24T07:30:00+08:00', [close('2026-12-23')]);
        expect(textOf(one('overview-quota'))).toBe('12/23 的查詢額度用完了，成分股要等盤中收到即時資料才會更新。');
        expect(textOf(one('index-overview'))).not.toContain('完全關閉');
    });

    it('前一天額度用完：盤中等即時資料，收到後不再說；換日再查又用完時才說今天', async () => {
        await quotaThenReopen('2026-12-24T10:31:10+08:00', [{ ...close('2026-12-24'), datetime: '2026-12-24T10:31:00' }]);
        expect(textOf(one('overview-quota'))).toBe('12/23 14:10 查詢成分股時額度用完了，之後沒有再查詢。成分股要等盤中收到即時資料才會更新。');
        const { LIFT } = await import('./index-overview-model');
        const live = (day: string) => act(async () => m.handlers.get('index_components')!(JSON.stringify({
            contract: { code: 'IX0001' }, projection: LIFT, date: day, calculated_at: `${day}T10:31:05+08:00`, market_phase: 'continuous_trading', simtrade: false,
            entries: [{ code: '2330', category: '24', value: '50', price: '100', reference: '99', price_chg: '1', pct_chg: '1.01', reference_weight_ppm: 1 }],
        })));
        await live('2026-12-24');
        expect(all('overview-stock')).toHaveLength(1);
        expect(all('overview-quota')).toHaveLength(0);
        expect(m.fetchIc).toHaveBeenCalledTimes(1);

        vi.setSystemTime(new Date('2026-12-25T10:31:10+08:00'));
        await live('2026-12-25');
        await settle();
        expect(m.fetchIc).toHaveBeenCalledTimes(2);
        expect(textOf(one('overview-quota'))).toContain('今天的查詢額度用完了');
    });
});

it('加權、櫃買的交易頁：不重複指數數值，成交金額與家數照樣顯示', async () => {
    m.quotes.set('IX0043', { index: quote({ code: 'IX0043', exchange: 'OTC' }) });
    await mount('trade', 'IX0043');
    expect(all('overview-value')).toHaveLength(0);
    expect(textOf(one('overview-amount'))).toBe('2,150 億');
    expect(textOf(one('overview-lift'))).toContain('拉抬櫃買最多');
    expect(all('overview-index')).toHaveLength(0);
});

it('大盤：加權有［選擇權］入口，櫃買沒有；交易頁裡的面板不重複放', async () => {
    await mount();
    await press('overview-index-IX0001');
    expect(all('options-entry')).toHaveLength(1);
    await press('overview-index-IX0043');
    expect(all('options-entry')).toHaveLength(0);
    await act(async () => view!.unmount());
    await mount('trade');
    expect(all('options-entry')).toHaveLength(0);
});
