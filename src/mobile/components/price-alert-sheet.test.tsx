// 到價提醒面板與掛載點：方向看得見、已成立不收、沒有現價不能設、刪除、再設一次、點名稱只開交易頁；沒有提醒時不載入監看
import { createElement, Fragment } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';

const m = vi.hoisted(() => ({
    contract: undefined as ContractInfo | undefined,
    contractFails: false,
    quote: undefined as unknown,
    fresh: undefined as unknown,
    snapshot: undefined as unknown,
    navigate: vi.fn(),
    unlock: vi.fn(),
    openTicket: vi.fn(),
    notify: vi.fn(),
    watchStart: vi.fn(() => () => undefined),
    watchLoads: 0,
    watchFails: false,
    watching: undefined as unknown as ReadonlyMap<string, string>,
}));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: () => m.contract,
    ensureContract: async () => { if (m.contractFails) throw new Error('404'); return m.contract; },
}));
vi.mock('../hooks/use-paced-quote', () => ({ usePacedQuote: () => m.quote, pacedFeed: () => ({ get: () => m.fresh ?? m.quote }) }));
vi.mock('../hooks/use-live-prices', () => ({ ROW_PRICE_MS: 500 }));
vi.mock('../hooks/use-live-snapshot', () => ({ useLiveSnapshot: () => ({ snapshot: m.snapshot, loading: false }) }));
vi.mock('../lib/fill-audio', () => ({ unlockFillAudio: m.unlock }));
vi.mock('../lib/hash-router', async importOriginal => ({ ...(await importOriginal<typeof import('../lib/hash-router')>()), navigate: m.navigate }));
vi.mock('../lib/mobile-store', () => ({ openTicket: m.openTicket }));
vi.mock('../../lib/trade', () => ({ notify: m.notify }));
vi.mock('../lib/price-alert-watch', () => ({
    getAlertWatchStates: () => m.watching, subscribeAlertWatchStates: () => () => undefined, startPriceAlertWatch: m.watchStart,
}));
vi.mock('../lib/deferred-modules', () => ({
    loadPriceAlertSheet: () => import('./price-alert-sheet'),
    loadPriceAlertWatch: async () => { m.watchLoads++; if (m.watchFails) throw new Error('chunk'); return import('../lib/price-alert-watch'); },
}));
vi.mock('./bottom-sheet', () => ({ BottomSheet: ({ open, title, children }: { open: boolean; title: string; children: unknown }) => (open ? createElement(Fragment, null, title, children as never) : null) }));
const WATCHING = new Map([['2330', 'watching' as const]]);

import { closePriceAlerts, openPriceAlerts } from '../lib/price-alert-link';
import { claimFired, createAlert, getAlerts } from '../lib/price-alerts';
import { rememberSymbolList, symbolListFor } from '../lib/symbol-list';
import { PriceAlertHost } from './price-alert-host';

const NOW = Date.parse('2026-12-24T10:00:00+08:00');
const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 590, limit_up: 649, limit_down: 531, update_date: '2026/12/24' } as unknown as ContractInfo;
const trade = (close: string) => ({ tick: { code: '2330', date: '2026/12/24', time: '09:59:59', close, high: '599', low: '588', price_chg: String(Number(close) - 590) } });

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer | undefined;
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => all(id)[0]!;
const click = (id: string) => act(async () => { one(id).props.onClick(); await vi.advanceTimersByTimeAsync(0); });
const type = (value: string) => act(async () => { one('alert-value').props.onChange({ target: { value } }); });
async function mount(code: string | null | undefined, createNodeMock?: (el: { props: unknown }) => unknown) {
    await act(async () => { view = create(createElement(PriceAlertHost), createNodeMock && { createNodeMock }); });
    if (code !== undefined) await act(async () => { openPriceAlerts(code); await vi.dynamicImportSettled(); await vi.advanceTimersByTimeAsync(0); });
}

// 面板第一次載入要編譯，慢的機器會超過一個測試的時限
beforeAll(() => import('./price-alert-sheet'), 60_000);
let data: Map<string, string>;
beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ now: NOW });
    data = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } });
    vi.stubGlobal('navigator', {});
    Object.assign(m, { contract: stock, contractFails: false, quote: trade('597'), fresh: undefined, snapshot: undefined, watchLoads: 0, watchFails: false, watching: WATCHING });
    for (const f of [m.navigate, m.unlock, m.openTicket, m.notify, m.watchStart]) f.mockClear();
});
afterEach(async () => {
    await act(async () => { closePriceAlerts(); view?.unmount(); });
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('設定', () => {
    it('寫出方向；設定後進清單，點擊內解鎖聲音，不碰下單', async () => {
        await mount('2330');
        expect(text(one('alert-now'))).toContain('現價 597');
        expect(one('alert-create').props.disabled).toBe(true); // 一開始帶入現價，要改高或改低
        await type('600');
        expect(text(one('alert-sentence'))).toContain('漲到 600 以上時通知');
        await type('590');
        expect(text(one('alert-sentence'))).toContain('跌到 590 以下時通知');
        await type('600');
        await click('alert-create');
        expect(m.unlock).toHaveBeenCalledWith(true);
        expect(getAlerts()).toMatchObject([{ code: '2330', kind: 'above', level: 600, seen: { high: 599, low: 588 } }]);
        expect(text(one('alert-state'))).toBe('提醒中');
        expect(text(one('alert-limits'))).toContain('不會送出任何委託');
        expect(m.openTicket).not.toHaveBeenCalled();
    });
    it('漲跌幅：已經到了不收', async () => {
        await mount('2330');
        await click('alert-mode-pct');
        await type('1');
        expect(text(one('alert-problem'))).toContain('已經到了');
        await type('5');
        await click('alert-create');
        expect(getAlerts()).toMatchObject([{ kind: 'change', level: 5 }]);
    });
    it('按下的當下價格已經過了：不照舊方向設定，請使用者重看', async () => {
        await mount('2330');
        await type('600');
        m.fresh = trade('601');
        await click('alert-create');
        expect(getAlerts()).toEqual([]);
        expect(text(one('alert-message'))).toContain('價格剛剛變動');
    });
    it('只有訂閱中斷前的成交、沒有快照：沒有現價，不能設', async () => {
        m.quote = { ...trade('597'), tradeOld: true };
        await mount('2330');
        expect(text(one('alert-now'))).toBe('沒有現價');
        await type('600');
        expect(one('alert-create').props.disabled).toBe(true);
    });
    it('重複、存不了：說明原因', async () => {
        await createAlert({ code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, seen: null });
        await mount('2330');
        await type('600');
        await click('alert-create');
        expect(text(one('alert-message'))).toContain('相同');
        vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => { throw new Error('quota'); } });
        await click('alert-create');
        expect(text(one('alert-message'))).toContain('提醒沒有設定');
    });
    it('讀不到商品資料：說明並可重試', async () => {
        m.contract = undefined;
        m.contractFails = true;
        await mount('2330');
        expect(all('alert-contract-failed')).toHaveLength(1);
        expect(all('alert-form')).toHaveLength(0);
    });
});

describe('清單', () => {
    beforeEach(async () => {
        await createAlert({ code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, seen: null });
        await claimFired([{ id: getAlerts()[0]!.id, price: 601, how: 'live' }]);
    });
    it('已通知的可以再設一次：帶入原本的條件，換掉舊的那則', async () => {
        await mount(null);
        expect(all('alert-form')).toHaveLength(0);
        expect(text(one('alert-state'))).toContain('已通知 10:00:00 · 成交 601');
        await click('alert-again');
        expect(one('alert-value').props.value).toBe('600');
        await click('alert-create');
        expect(getAlerts()).toHaveLength(1);
        expect(getAlerts()[0]!.state).toBe('active');
        expect(all('alert-form')).toHaveLength(0);
    });
    it('再設一次時價格已經超過：說明已成立，不會變成相反的方向；改了價格才能設，按鈕也不同', async () => {
        m.quote = trade('605');
        await mount(null);
        await click('alert-again');
        expect(text(one('alert-problem'))).toContain('現價 605，原本的「漲到 600 以上」已經成立');
        expect(one('alert-create').props.disabled).toBe(true);
        await type('602');
        expect(text(one('alert-sentence'))).toContain('跌到 602 以下');
        expect(text(one('alert-create'))).toBe('設定提醒');
        await type('610');
        expect(text(one('alert-create'))).toBe('再設一次');
        await click('alert-create');
        expect(getAlerts()).toMatchObject([{ kind: 'above', level: 610, state: 'active' }]);
    });
    it('再設一次：按下的當下價格已經超過，不設相反的方向', async () => {
        await mount(null);
        await click('alert-again');
        m.fresh = trade('605');
        await click('alert-create');
        expect(getAlerts()).toMatchObject([{ kind: 'above', level: 600, state: 'fired' }]);
        expect(text(one('alert-message'))).toContain('已經成立');
    });
    it('再設一次：捲到表單並移入焦點；一般打開時不捲', async () => {
        const area = { scrollIntoView: vi.fn(), focus: vi.fn() };
        const nodes = (el: { props: unknown }) => ((el.props as Record<string, unknown>)['data-testid'] === 'alert-form-area' ? area : null);
        await mount('2330', nodes);
        expect(area.scrollIntoView).not.toHaveBeenCalled();
        await click('alert-again');
        expect(area.scrollIntoView).toHaveBeenCalledOnce();
        expect(area.focus).toHaveBeenCalledOnce();
    });
    it.each([
        ['unchecked', '還沒查到'], ['waiting', '還沒開始提醒'], ['failed', '現在不會提醒'], ['gone', '已失效'], [undefined, '還沒開始提醒'],
    ])('沒有完整在提醒（%s）：清單寫明，仍可刪除', async (state, words) => {
        await createAlert({ code: '2317', name: '鴻海', type: 'STK', kind: 'above', level: 300, seen: null });
        m.watching = new Map(state ? [['2317', state]] : []);
        await mount(null);
        expect(text(all('alert-state')[0]!)).toContain(words);
        await click('alert-delete');
        expect(getAlerts().map(a => a.code)).toEqual(['2330']);
    });
    it('刪除；點名稱只開交易頁', async () => {
        await mount(null);
        await click('alert-open');
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: '2330' });
        expect(m.openTicket).not.toHaveBeenCalled();
        await act(async () => { openPriceAlerts(null); });
        await click('alert-delete');
        expect(getAlerts()).toEqual([]);
        expect(all('alert-empty')).toHaveLength(1);
    });
});

describe('點名稱開交易頁', () => {
    it.each([
        ['在別的頁面', '#/watchlist', null], ['在別檔的交易頁', '#/trade/2317', null], ['已經在這一檔的交易頁', '#/trade/2330', '持倉'],
    ])('%s：來源清單', async (_name, hash, title) => {
        await createAlert({ code: '2330', name: '台積電', type: 'STK', kind: 'above', level: 600, seen: null });
        vi.stubGlobal('location', { hash });
        rememberSymbolList('持倉', [{ key: '2330' }, { key: '2603' }], '2330');
        await mount(null);
        await click('alert-open');
        expect(m.navigate).toHaveBeenLastCalledWith({ name: 'trade', code: '2330' });
        expect(symbolListFor('2330')?.title ?? null).toBe(title);
    });
});

describe('監看的載入', () => {
    it('沒有提醒不載入；設了第一則才載入', async () => {
        await mount(undefined);
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(m.watchLoads).toBe(0);
        await act(async () => { await createAlert({ code: '2330', name: '', type: 'STK', kind: 'above', level: 600, seen: null }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); await vi.dynamicImportSettled(); });
        expect(m.watchLoads).toBe(1);
        expect(m.watchStart).toHaveBeenCalledOnce();
    });
    it('載入失敗：說明提醒沒有作用，回到前景再試', async () => {
        const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        vi.stubGlobal('document', doc);
        m.watchFails = true;
        await createAlert({ code: '2330', name: '', type: 'STK', kind: 'above', level: 600, seen: null });
        await mount(undefined);
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', title: '到價提醒沒有啟動' }));
        m.watchFails = false;
        await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); await vi.dynamicImportSettled(); });
        expect(m.watchStart).toHaveBeenCalledOnce();
    });
});
