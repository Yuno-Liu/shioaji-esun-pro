// 台指選擇權 T 字報價頁：讀取、置中、捲動停下才換訂閱、即時與快照的樣子、開交易頁與返回、各種沒有資料的情形。
// 捲動區與元素高度用替身：列高 60、上方說明 200、畫面 800（底部分頁列 100）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import { janContracts, junContracts, ROOTS, weeklyContracts } from '../components/options/chain-test-data';

const m = vi.hoisted(() => ({
    status: 'live',
    statusListeners: new Set<() => void>(),
    quotes: new Map<string, { bidask?: unknown }>(),
    listeners: new Map<string, Set<() => void>>(),
    held: new Set<string>(),
    peak: 0,
    fails: false,
    roots: vi.fn(),
    options: vi.fn(),
    snapshots: vi.fn(),
    navigate: vi.fn(),
    visible: true,
    visibleListeners: new Set<() => void>(),
    openTicket: vi.fn(),
}));
vi.mock('../../lib/stream', () => ({
    ensureStream: () => undefined,
    getStreamStatus: () => m.status,
    subscribeStatusStore: (l: () => void) => { m.statusListeners.add(l); return () => { m.statusListeners.delete(l); }; },
    getQuote: (code: string) => m.quotes.get(code),
    subscribeQuoteStore: (code: string, l: () => void) => {
        const set = m.listeners.get(code) ?? new Set();
        m.listeners.set(code, set.add(l));
        return () => { set.delete(l); };
    },
    getRegisteredSubscriptions: () => (m.fails ? [] : [...m.held].map(code => ({ code, quote_type: 'BidAsk' }))),
    registerCodeAlias: () => undefined,
}));
vi.mock('../../lib/quote-ownership', async () => {
    const { setQuoteFeed } = await import('../../lib/book-continuity');
    return {
        retainQuote: (c: ContractBase, type: 'BidAsk') => {
            m.held.add(c.code);
            m.peak = Math.max(m.peak, m.held.size);
            setQuoteFeed(c, type, false, 'open');
            return () => { m.held.delete(c.code); setQuoteFeed(c, type, false, 'closed'); };
        },
        resendContractQuotes: async () => undefined,
    };
});
vi.mock('../../lib/shioaji', () => ({ fetchOptionRoots: m.roots, fetchOptions: m.options, fetchSnapshots: m.snapshots }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async () => ({ security_type: 'FUT', exchange: 'TAIFEX', code: 'TXFR1', target_code: 'TXFA7' }) }));
vi.mock('../../lib/quote-quota', async importOriginal => ({ ...await importOriginal<object>(), confirmEmpty: (p: Promise<unknown>) => p, onQuotaReset: () => () => undefined }));
vi.mock('../lib/hash-router', async importOriginal => ({ ...await importOriginal<object>(), navigate: m.navigate }));
vi.mock('../lib/mobile-store', () => ({ openTicket: m.openTicket }));
vi.mock('../components/trade-info/use-document-visible', async () => {
    const { useSyncExternalStore } = await import('react');
    return { useDocumentVisible: () => useSyncExternalStore(l => { m.visibleListeners.add(l); return () => { m.visibleListeners.delete(l); }; }, () => m.visible) };
});

import { resetChainContracts } from '../components/options/chain-contracts';
import { chainFeed, KEEP_MS } from '../components/options/chain-feed';
import { OptionsEntry, resetOptionExpiryForTest, saveChainPlace, saveOptionExpiry, savedOptionExpiry } from '../components/options/options-entry';
import { symbolListFor } from '../lib/symbol-list';
import { OptionsPage, SCROLL_REST_MS } from './options-page';

const NOW = Date.parse('2026-12-24T10:31:00+08:00');
const ROW = 60, HEAD = 200, TITLE = 50, HEIGHT = 800;
const main = Object.assign(new EventTarget(), {
    scrollTop: 0, clientHeight: HEIGHT, getBoundingClientRect: () => ({ top: 0, height: HEIGHT }),
}) as EventTarget & { scrollTop: number };
const nodeMock = (element: { props: Record<string, unknown> }) => {
    const id = element.props['data-testid'];
    if (id === 'chain-head') return { getBoundingClientRect: () => ({ top: Math.max(0, TITLE - main.scrollTop), height: HEAD }) };
    if (id === 'chain-list') {
        return { closest: () => main, firstElementChild: { getBoundingClientRect: () => ({ height: ROW }) }, getBoundingClientRect: () => ({ top: TITLE + HEAD - main.scrollTop }) };
    }
    return null;
};

const clock = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
const answer = (list: ContractBase[]) => list.map(c => ({
    code: c.target_code || c.code, datetime: clock(), close: c.code === 'IX0001' ? 37412.5 : c.code === 'TXFR1' ? 37430 : 120, buy_price: 119, sell_price: 121, total_volume: 5,
}) as Snapshot);
let view: ReactTestRenderer | undefined;
const run = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { await act(async () => { view = create(createElement(OptionsPage), { createNodeMock: nodeMock as never }); }); await run(50); };
const leave = async () => { await act(async () => view?.unmount()); view = undefined; };
const hosts = (id: string) => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const text = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : text(c))).join('');
const row = (strike: number) => hosts('chain-row').find(n => n.props['data-strike'] === strike)!;
const cell = (strike: number, side: 'call' | 'put' = 'call') => row(strike).find(n => n.props['data-testid'] === `chain-${side}` && typeof n.type === 'string');
const scroll = (top: number) => act(async () => { main.scrollTop = top; main.dispatchEvent(new Event('scroll')); });
/** 畫面中間（上方說明與底部分頁列之間）是哪個履約價 */
const middle = () => 34400 + Math.floor((main.scrollTop - TITLE + (HEIGHT - 100 - HEAD) / 2) / ROW) * 100;
const book = (code: string, bid: string, ask: string) => act(async () => {
    m.quotes.set(code, { bidask: { code, date: '2026-12-24', time: '10:31:20', bid_price: [bid], bid_volume: [2], ask_price: [ask], ask_volume: [3] } });
    m.listeners.get(code)?.forEach(l => l());
});

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('getComputedStyle', () => ({ paddingBottom: '100px' }));
    vi.stubGlobal('sessionStorage', undefined);
    main.scrollTop = 0;
    m.status = 'live';
    m.fails = false;
    m.visible = true;
    m.peak = 0;
    m.quotes.clear();
    m.held.clear();
    m.navigate.mockClear();
    m.openTicket.mockClear();
    m.roots.mockReset().mockResolvedValue(ROOTS);
    m.options.mockReset().mockImplementation(async (root: string, q: { deliveryMonth?: string } = {}) => {
        if (root === 'TXO') return [...janContracts(), ...junContracts()].filter(c => !q.deliveryMonth || c.delivery_month === q.deliveryMonth);
        return root === 'TX5' ? weeklyContracts('TX5', '2026-12-30') : [];
    });
    m.snapshots.mockReset().mockImplementation(async (list: ContractBase[]) => answer(list));
    resetChainContracts();
    saveChainPlace(null);
    resetOptionExpiryForTest();
});
afterEach(async () => {
    await leave();
    vi.setSystemTime(Date.now() + KEEP_MS + 1_000);
    chainFeed.forgetOld();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('開啟與置中', () => {
    it('最近的到期、價平在中間、標出價平與價內、寫出基準與時間', async () => {
        await open();
        const select = view!.root.findByProps({ 'data-testid': 'chain-expiry' });
        const labels = view!.root.findAllByType('option').map(text);
        expect(labels[0]).toContain('12/30');
        expect(labels[0]).toContain('週選');
        expect(labels[0]).toMatch(/剩|天/);
        expect(labels.at(-1)).toBe('更遠的月份…');
        await act(async () => { view!.root.findAll(n => n.type === 'select')[0]!.props.onChange({ target: { value: 'TXO:2027-01-20' } }); });
        await run(50);
        expect(select).toBeTruthy();
        expect(savedOptionExpiry()).toBe('TXO:2027-01-20');
        expect(middle()).toBe(37400);
        expect(hosts('chain-row').filter(n => n.props['data-atm'])).toEqual([row(37400)]);
        expect(text(hosts('chain-reference')[0]!)).toBe('剩 27 天・加權 37,412.50（10:31:00）');
        expect(cell(37000).props['aria-label']).toContain('買權 37,000，價內');
        expect(cell(37000, 'put').props['aria-label']).not.toContain('價內');
        expect(cell(38000, 'put').props['aria-label']).toContain('價內');
    });

    it('最多 24 筆訂閱；沒有即時的列是快照（樣式與時間不同）', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(11_000);
        expect(m.held.size).toBe(24);
        expect(m.peak).toBeLessThanOrEqual(24);
        await book('TXO37400A7', '1530', '1545');
        await book('TXO37400M7', '1500', '0');
        await run(300);
        const live = cell(37400), old = cell(39000);
        expect(live.props['data-quote']).toBe('live');
        expect(text(live)).toBe('1,5301,545成交 120');
        expect(text(cell(37400, 'put'))).toContain('1,500無');
        expect(old.props['data-quote']).toBe('snapshot');
        expect(old.props.className).not.toBe(live.props.className);
        const stamp = (k: number) => text(row(k).find(n => n.props['data-testid'] === 'chain-stamp' && typeof n.type === 'string'));
        expect(stamp(37400)).toBe('價平・即時');
        expect(stamp(39000)).toMatch(/^10:31:\d\d$/);
    });

    it.each([['盤中', '2026-12-24T10:31:00+08:00'], ['休市中', '2026-12-26T12:00:00+08:00']])('%s，價平離估計的位置很遠：移過去之後不用等 10 秒，只多讀一次', async (_, now) => {
        vi.setSystemTime(Date.parse(now));
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list).map(s => (s.code === 'IX0001' || s.code === 'TXFA7' ? { ...s, close: 39710 } : s)));
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        expect(middle()).toBe(39700);
        expect(text(cell(39700))).toBe('——成交 —');
        await run(1_600);
        for (const k of [39400, 39700, 40000]) for (const side of ['call', 'put'] as const) expect(text(cell(k, side))).toBe('119121成交 120');
        expect(m.snapshots).toHaveBeenCalledTimes(2);
        await run(8_000);
        expect(m.snapshots).toHaveBeenCalledTimes(2);
    });

    it('換到期日、捲到沒讀過的地方：不用等 10 秒', async () => {
        await open();
        await run(3_000);
        expect(m.snapshots).toHaveBeenCalledTimes(1);
        await act(async () => { view!.root.findAll(n => n.type === 'select')[0]!.props.onChange({ target: { value: 'TXO:2027-01-20' } }); });
        await run(50);
        expect(text(cell(37400))).toBe('119121成交 120');
        await scroll(main.scrollTop + 22 * ROW);
        expect(text(cell(39600))).toBe('——成交 —');
        await run(1_600);
        expect(text(cell(39600))).toBe('119121成交 120');
        expect(m.snapshots).toHaveBeenCalledTimes(3);
        await act(async () => { hosts('chain-to-atm')[0]!.props.onClick(); });
        main.dispatchEvent(new Event('scroll'));
        await run(5_000);
        expect(m.snapshots).toHaveBeenCalledTimes(3);
    });

    it('捲動停下 400 毫秒才換訂閱；使用者捲動後不再自動移動；［回到價平］', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(11_000);
        const before = [...m.held].sort();
        for (let i = 0; i < 10; i++) { await scroll(main.scrollTop + 60); await run(100); }
        expect([...m.held].sort()).toEqual(before);
        const at = main.scrollTop;
        await run(SCROLL_REST_MS + 12_000);
        expect([...m.held].sort()).not.toEqual(before);
        expect(m.held.size).toBe(24);
        expect(m.peak).toBeLessThanOrEqual(24);
        expect(main.scrollTop).toBe(at);
        await act(async () => { hosts('chain-to-atm')[0]!.props.onClick(); });
        expect(middle()).toBe(37400);
    });

    it('報價很密時頁面與其他列不重繪', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(11_000);
        const other = row(37500).props, list = hosts('chain-list')[0]!.props;
        for (let i = 0; i < 50; i++) await book('TXO37400A7', String(1500 + i), '1600');
        await run(300);
        expect(text(cell(37400))).toContain('1,549');
        expect(row(37500).props).toBe(other);
        expect(hosts('chain-list')[0]!.props).toBe(list);
    });
});

describe('離開與返回', () => {
    it('點買權只開交易頁、把同一側的履約價交給上一檔／下一檔；離開放掉訂閱；返回到同一個到期與位置', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(6_000);
        await scroll(main.scrollTop + 605);
        const at = main.scrollTop;
        await act(async () => { cell(38000).props.onClick(); });
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: 'TXO38000A7' });
        expect(m.openTicket).not.toHaveBeenCalled();
        const list = symbolListFor('TXO38000A7')!;
        const i = list.entries.findIndex(e => e.key === 'TXO38000A7');
        expect(list.title).toBe('01/20 月選 買權');
        expect([list.entries[i - 1]!.key, list.entries[i + 1]!.key]).toEqual(['TXO37900A7', 'TXO38100A7']);
        await leave();
        expect(m.held.size).toBe(0);
        main.scrollTop = 0;
        const reads = m.options.mock.calls.length;
        await open();
        expect(main.scrollTop).toBe(at);
        expect(m.options).toHaveBeenCalledTimes(reads);
    });

    it('從入口再開一次：不回到上次的位置，現在的價平放中間', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(6_000);
        expect(middle()).toBe(37400);
        await leave();
        m.snapshots.mockImplementation(async (list: ContractBase[]) => answer(list).map(s => (s.code === 'IX0001' ? { ...s, close: 38210 } : s)));
        await run(60_000);
        let entry!: ReactTestRenderer;
        await act(async () => { entry = create(createElement(OptionsEntry, { contract: { security_type: 'IND', code: 'IX0001' } as ContractBase })); });
        await act(async () => { entry.root.findAllByProps({ 'data-testid': 'options-entry' }).at(-1)!.props.onClick(); });
        await act(async () => entry.unmount());
        await open();
        await run(1_000);
        expect(row(38200).props['data-atm']).toBe('true');
        expect(middle()).toBe(38200);
    });

    it('退到背景放掉訂閱、不讀快照；回來再訂', async () => {
        await open();
        await run(11_000);
        const reads = m.snapshots.mock.calls.length;
        await act(async () => { m.visible = false; m.visibleListeners.forEach(l => l()); });
        await run(60_000);
        expect(m.held.size).toBe(0);
        expect(m.snapshots).toHaveBeenCalledTimes(reads);
        await act(async () => { m.visible = true; m.visibleListeners.forEach(l => l()); });
        await run(6_000);
        expect(m.held.size).toBe(24);
    });

    it('換到期日放掉原本的', async () => {
        await open();
        await run(11_000);
        expect([...m.held].every(c => c.startsWith('TX5'))).toBe(true);
        await act(async () => { view!.root.findAll(n => n.type === 'select')[0]!.props.onChange({ target: { value: 'TXO:2027-01-20' } }); });
        await run(8_000);
        expect([...m.held].every(c => c.startsWith('TXO'))).toBe(true);
        expect(m.peak).toBeLessThanOrEqual(24);
    });
});

describe('沒有資料與說明', () => {
    it('更遠的月份：選了才讀，讀到後加入選單', async () => {
        await open();
        expect(m.options.mock.calls.some(([root, q]) => root === 'TXO' && !q?.deliveryMonth)).toBe(false);
        await act(async () => { view!.root.findAll(n => n.type === 'select')[0]!.props.onChange({ target: { value: 'more' } }); });
        await run(50);
        expect(view!.root.findAllByType('option').map(text).join()).toContain('06/16');
        expect(text(hosts('chain-more')[0]!)).toContain('已加入');
    });

    it('記住的是更遠的月份：直接讀全部，回到那個月份', async () => {
        saveOptionExpiry('TXO:2027-06-16');
        await open();
        await run(50);
        expect(view!.root.findAll(n => n.type === 'select')[0]!.props.value).toBe('TXO:2027-06-16');
    });

    it('記住的已經到期：改看最近的並說明', async () => {
        saveOptionExpiry('TX4:2026-12-23');
        await open();
        expect(text(hosts('chain-switched')[0]!)).toContain('原本看的 12/23 到期日已經到期或沒有合約，改看 12/30 週選');
    });

    it('讀不到合約、沒有合約、只缺一部分，說明各不同', async () => {
        m.roots.mockRejectedValue(new Error('x'));
        m.options.mockRejectedValue(new Error('x'));
        await open();
        expect(hosts('chain-load-error')).toHaveLength(1);
        await leave();
        m.roots.mockResolvedValue(ROOTS);
        m.options.mockResolvedValue([]);
        await open();
        expect(text(hosts('chain-empty')[0]!)).toContain('今天沒有台指選擇權合約');
        await leave();
        resetChainContracts();
        m.options.mockImplementation(async (root: string) => { if (root === 'TX5') throw new Error('502'); return root === 'TXO' ? janContracts() : []; });
        await open();
        expect(text(hosts('chain-partial')[0]!)).toContain('沒有讀到 TX5');
        expect(hosts('chain-row').length).toBeGreaterThan(0);
    });

    it('訂閱失敗說明並留著快照；重試', async () => {
        m.fails = true;
        await open();
        await run(5_000);
        expect(text(hosts('chain-sub-failed')[0]!)).toContain('即時報價沒有訂閱成功，先顯示快照');
        expect(cell(37400).props['data-quote']).toBe('snapshot');
        m.fails = false;
        await act(async () => { hosts('chain-sub-retry')[0]!.props.onClick(); });
        await run(8_000);
        expect(hosts('chain-sub-failed')).toHaveLength(0);
        expect(m.held.size).toBe(24);
    });

    it('即時報價停住：改用快照並說明，收到新的就消失', async () => {
        saveOptionExpiry('TXO:2027-01-20');
        await open();
        await run(9_000);
        await book('TXO37400A7', '80', '82');
        await run(1_000);
        expect(cell(37400).props['data-quote']).toBe('live');
        await run(30_000);
        expect(cell(37400).props['data-quote']).toBe('snapshot');
        expect(text(hosts('chain-sub-stalled')[0]!)).toBe('1 個合約的即時報價停住了，先顯示快照。最快每分鐘重新訂閱一次。');
        await book('TXO37400A7', '119', '121');
        await run(5_000);
        expect(cell(37400).props['data-quote']).toBe('live');
        expect(hosts('chain-sub-stalled')).toHaveLength(0);
    });

    it('快照讀不到：不標價平、不顯示價格，說明原因', async () => {
        m.snapshots.mockRejectedValue(new Error('500'));
        await open();
        expect(text(hosts('chain-reference')[0]!)).toContain('沒有讀到加權或台指期的價格');
        expect(text(hosts('chain-read-error')[0]!)).toContain('報價讀取失敗');
        expect(hosts('chain-row').some(n => n.props['data-atm'])).toBe(false);
        expect(text(cell(37400))).toBe('——成交 —');
        expect(cell(37400).props['aria-label']).not.toContain('價內');
    });

    it('斷線、休市、夜盤的說明', async () => {
        await open();
        expect(text(hosts('chain-status')[0]!)).toContain('日盤');
        await act(async () => { m.status = 'down'; m.statusListeners.forEach(l => l()); });
        expect(text(hosts('chain-status')[0]!)).toContain('即時連線中斷');
        m.status = 'live';
        await leave();
        vi.setSystemTime(Date.parse('2026-12-24T14:00:00+08:00'));
        await open();
        expect(text(hosts('chain-status')[0]!)).toContain('休市中');
        await run(5_000);
        expect(m.held.size).toBe(0);
        await leave();
        vi.setSystemTime(Date.parse('2026-12-24T21:00:00+08:00'));
        await open();
        expect(text(hosts('chain-status')[0]!)).toContain('夜盤');
    });
});
