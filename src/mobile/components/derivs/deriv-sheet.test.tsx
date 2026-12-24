// 「股期・權證」面板：讀取時機、合成一個請求、只查看得到的列、篩選與顯示更多、舊的一天不當成今天、點列只換商品、失敗與背景
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import { SNAP_ASKED, SNAPS_2330 } from '../../lib/__fixtures__/deriv-snapshots';
import { FUTURES_2330, WARRANTS_2330 } from '../../lib/__fixtures__/stock-derivs';

const m = vi.hoisted(() => ({ futures: vi.fn(), warrants: vi.fn(), snapshots: vi.fn(), navigate: vi.fn(), remember: vi.fn(), ticket: vi.fn(), send: vi.fn(), visible: true, listeners: new Set<() => void>(), contract: [] as ((e: Record<string, unknown>) => void)[], cache: new Map<string, unknown>() }));
vi.mock('../../../lib/shioaji', () => ({
    fetchFutures: m.futures, fetchWarrants: m.warrants, fetchWarrantUnderlyings: vi.fn(async () => []), fetchSnapshots: m.snapshots,
    placeStockOrder: m.send, placeFuturesOrder: m.send, placeComboOrder: m.send, cancelOrder: m.send, updateOrderPrice: m.send, updateOrderQty: m.send,
}));
vi.mock('../../../lib/stream', () => ({ onContractEvent: (l: (e: Record<string, unknown>) => void) => { m.contract.push(l); return () => undefined; } }));
vi.mock('../../../lib/contracts-cache', () => ({ getCachedContract: (c: string) => m.cache.get(c), primeContract: (c: { code: string }) => { m.cache.set(c.code, c); } }));
vi.mock('../../../lib/quote-quota', async importOriginal => ({ ...await importOriginal<typeof import('../../../lib/quote-quota')>(), confirmEmpty: (p: Promise<unknown>) => p }));
vi.mock('../../lib/hash-router', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/hash-router')>(), navigate: m.navigate }));
vi.mock('../../lib/symbol-list', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/symbol-list')>(), rememberSymbolList: m.remember }));
vi.mock('../../lib/mobile-store', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/mobile-store')>(), openTicket: m.ticket }));
vi.mock('../trade-info/use-document-visible', async () => {
    const { useSyncExternalStore } = await import('react');
    return { useDocumentVisible: () => useSyncExternalStore(l => { m.listeners.add(l); return () => { m.listeners.delete(l); }; }, () => m.visible) };
});

import { getDerivSheet, openDerivSheet } from '../../lib/deriv-link';
import { resetFuturesListsForTest } from '../../lib/futures-lists';
import { resetSheetStackForTest } from '../../lib/sheet-stack';
import { loadStockFutures, primeKnownWarrant, resetStockDerivsForTest } from '../../lib/stock-derivs';
import { DerivSheet } from './deriv-sheet';
import { BASIS_KEEP_MS, PAGE, resetWarrantFilterForTest, SETTLE_MS, WARRANT_REFRESH_MS } from './warrants-part';

const stock = {
    exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', currency: 'TWD', region: 'TW',
    limit_up: 2330, limit_down: 1910, reference: 2120, day_trade: 'Yes', update_date: '2026-12-25', category: '', margin_trading_balance: 0, short_selling_balance: 0,
} as ContractInfo;
type Row = Record<string, unknown>;
let table: Record<string, Row>;
const TODAY = '2026-12-25T10:00:00';
const quote = (over: Row = {}): Row => ({ datetime: TODAY, close: 1, change_price: 0.1, total_volume: 5, buy_price: 0.95, sell_price: 1, ...over });

let view: ReactTestRenderer | undefined;
const all = (id: string): ReactTestInstance[] => view!.root.findAll(n => typeof n.type === 'string' && n.props['data-testid'] === id);
const one = (id: string) => { const n = all(id)[0]; if (!n) throw new Error(`沒有 ${id}`); return n; };
const text = (n: unknown): string => (typeof n === 'string' ? n : ((n as { children?: unknown[] }).children ?? []).map(text).join(''));
const row = (code: string) => view!.root.findAll(n => n.type === 'button' && n.props['data-code'] === code)[0]!;
const codes = (id: string) => all(id).map(n => n.props['data-code'] as string);
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (id: string) => act(async () => { one(id).props.onClick(); });
const pick = (id: string, value: string) => act(async () => { one(id).props.onChange({ target: { value } }); });
const sent = () => m.snapshots.mock.calls.map(([list]) => (list as { code: string }[]).map(c => c.code));
const show = (on: boolean) => act(async () => { view!.update(createElement(DerivSheet, { open: on, onClose: () => undefined, contract: stock })); });
const setVisible = (v: boolean) => act(async () => { m.visible = v; m.listeners.forEach(l => l()); });
async function open(part: 'futures' | 'warrants' = 'futures', contract = stock) {
    openDerivSheet(contract.code);
    await act(async () => { view = create(createElement(DerivSheet, { open: true, onClose: () => undefined, contract })); });
    await wait(0);
    if (part === 'warrants') {
        await press('deriv-tab-warrants');
        await wait(SETTLE_MS + 1_500);
    }
}

beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(`${TODAY}+08:00`) + 5_000 });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.visible = true;
    m.cache.clear();
    table = {
        2330: quote({ close: 2120, change_price: -5, total_volume: 20_000 }),
        CDFA7: quote({ close: 2126, change_price: 1, total_volume: 321 }),
        CDFB7: quote({ close: 2100, datetime: '2026-12-24T13:44:00' }),
        CDFC7: quote({ close: 2125, total_volume: 0 }),
    };
    m.futures.mockReset().mockResolvedValue(FUTURES_2330);
    m.warrants.mockReset().mockResolvedValue(WARRANTS_2330);
    m.snapshots.mockReset().mockImplementation(async (list: { code: string }[]) => list.flatMap(c => {
        const known = table[c.code] ?? (/^\d{5}[0-9A-Z]$/.test(c.code) ? quote() : null);
        return known ? [{ code: c.code, ...known }] : [];
    }));
    for (const f of [m.navigate, m.remember, m.ticket, m.send]) f.mockReset();
    resetStockDerivsForTest();
    resetFuturesListsForTest();
    resetWarrantFilterForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    resetSheetStackForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('股期', () => {
    it('現貨和全部月份合成一個請求；價差的點數與百分比、量、時間；每 10 秒更新；不讀權證', async () => {
        await open();
        expect(sent()).toEqual([['2330', 'CDFA7', 'CDFB7', 'CDFC7', 'CDFF7', 'CDFI7', 'QFFA7', 'QFFB7', 'QFFC7', 'QFFF7', 'QFFI7']]);
        const near = text(row('CDFA7'));
        expect(near).toContain('2027/01');
        expect(near).toContain('2,126');
        expect(near).toContain('價差 +6 (+0.28%)');
        expect(near).toContain('量 321 口');
        expect(near).toContain('10:00');
        expect(near).toContain('▲1');
        await wait(10_100);
        expect(sent()).toHaveLength(2);
        expect(m.warrants).not.toHaveBeenCalled();
    });

    it('今天沒有成交的遠月不顯示昨天的價格；沒有回覆的寫沒有查到', async () => {
        await open();
        for (const code of ['CDFB7', 'CDFC7']) {
            expect(text(row(code))).toContain('今天沒有成交');
            expect(text(row(code))).not.toMatch(/2,1\d\d|價差/);
        }
        expect(text(row('CDFF7'))).toContain('沒有查到');
        expect(all('deriv-old-day')).toHaveLength(0);
    });

    it('全部都是前一天的（開盤前）：寫出是哪一天的', async () => {
        for (const r of Object.values(table)) r.datetime = '2026-12-24T13:29:00';
        vi.setSystemTime(Date.parse('2026-12-25T07:30:00+08:00'));
        await open();
        expect(text(one('deriv-old-day'))).toContain('下面是 12/24 的');
        expect(text(row('CDFA7'))).toContain('價差 +6');
        expect(text(row('CDFC7'))).toContain('12/24 沒有成交');
        expect(text(one('deriv-asked'))).toContain('非交易時間不更新');
        await wait(60_000);
        expect(sent()).toHaveLength(1);
    });

    it('現貨沒有今天的成交時不算價差', async () => {
        table[2330]!.total_volume = 0;
        await open();
        expect(text(row('CDFA7'))).toContain('價差 —');
    });

    it('背景時不查；失敗後停止並可重試，價格停在哪個時間要寫出來', async () => {
        await open();
        await setVisible(false);
        await wait(30_000);
        expect(sent()).toHaveLength(1);
        await setVisible(true);
        await wait(0);
        m.snapshots.mockRejectedValue(new Error('500'));
        await wait(11_000);
        const n = sent().length;
        expect(text(one('deriv-feed-error'))).toMatch(/已停止更新。下面的價格停在 10:00:/);
        await wait(60_000);
        expect(sent()).toHaveLength(n);
        await press('deriv-feed-retry');
        await wait(0);
        expect(sent()).toHaveLength(n + 1);
    });

    it('清單讀取失敗可重試；沒有股期時說明', async () => {
        m.futures.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([]);
        await open();
        expect(text(one('deriv-futures-error'))).toContain('清單讀取失敗');
        expect(sent()).toHaveLength(0);
        await press('deriv-futures-error-retry');
        await wait(0);
        expect(all('deriv-futures-empty').length).toBeGreaterThan(0);
    });

    it('點一列：交出畫面順序、關面板、開那一檔的交易頁；不開下單面板、不送單', async () => {
        await open();
        await act(async () => { row('CDFB7').props.onClick(); });
        expect(m.remember.mock.calls[0]![0]).toBe('台積電 股期');
        expect(m.remember.mock.calls[0]![1].map((e: { key: string }) => e.key).slice(0, 3)).toEqual(['CDFA7', 'CDFB7', 'CDFC7']);
        expect(m.remember.mock.calls[0]!.slice(2)).toEqual(['CDFB7', '2330']);
        expect(getDerivSheet()).toBeNull();
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: 'CDFB7' });
        expect(m.ticket).not.toHaveBeenCalled();
        expect(m.send).not.toHaveBeenCalled();
    });
});

describe('股期的夜盤（真實快照）', () => {
    const real = (asked: number, over: Record<string, Row> = {}) => {
        vi.setSystemTime(asked);
        table = Object.fromEntries(SNAPS_2330.map(r => [r.code, { ...r, ...over[r.code] }]));
    };
    const when = (code: string) => text(row(code).findAll(n => n.props['data-testid'] === 'deriv-when')[0]);

    it('01:55：兩邊的時間都寫出來、寫明股票已收盤，價差照算，夜盤照常更新', async () => {
        real(SNAP_ASKED);
        await open();
        expect(text(one('deriv-night'))).toBe('夜盤時間，股票已收盤。現貨停在 12/24 最後的價格，價差只供參考。');
        expect(all('deriv-old-day')).toHaveLength(0);
        expect(text(one('deriv-spot-when'))).toBe('已收盤 12/24 14:30');
        expect(when('CDFA7')).toBe('夜盤 01:53');
        expect(text(row('CDFA7'))).toContain('價差 +13 (+0.61%)');
        expect(when('CDFF7')).toBe('日盤 10:32');
        expect(text(row('CDFI7'))).toContain('12/24 沒有成交');
        expect(text(view!.toJSON())).not.toContain('成交時間不明');
        expect(text(one('deriv-asked'))).toContain('每 10 秒更新');
        await wait(10_100);
        expect(sent()).toHaveLength(2);
    });

    it('20:00 還沒有夜盤成交：仍寫明是夜盤時間、股票已收盤，日盤的價格標日盤', async () => {
        real(Date.parse('2026-12-24T20:00:00+08:00'), { CDFA7: { datetime: '2026-12-24T13:44:50' } });
        await open();
        expect(text(one('deriv-night'))).toContain('股票已收盤');
        expect(when('CDFA7')).toBe('日盤 13:44');
    });

    it('星期六：寫明夜盤已收盤、是哪一天的，不再更新', async () => {
        real(Date.parse('2026-12-26T10:00:00+08:00'), { CDFA7: { datetime: '2026-12-26T04:59:00' }, 2330: { datetime: '2026-12-25T14:30:00' } });
        await open();
        expect(text(one('deriv-night'))).toBe('夜盤已收盤。下面是 12/25 日盤和夜盤最後的成交。');
        expect(when('CDFA7')).toBe('夜盤 04:59');
        expect(text(one('deriv-asked'))).toContain('非交易時間不更新');
    });

    it('14:00：凌晨的成交寫明是前一個夜盤的，不和今天的股價算價差', async () => {
        real(Date.parse('2026-12-25T14:00:00+08:00'), { 2330: { datetime: '2026-12-25T13:30:00' }, CDFA7: { datetime: '2026-12-25T13:44:00' } });
        await open();
        expect(all('deriv-night')).toHaveLength(0);
        expect(when('QFFF7')).toBe('前一個夜盤 01:12');
        expect(text(row('QFFF7'))).toContain('價差 —');
        expect(when('CDFA7')).toBe('13:44');
        expect(text(row('CDFA7'))).toContain('價差 +13');
    });

    it('近月最後交易日 13:35：近月已收盤，其他月份還在交易，仍寫照常更新', async () => {
        real(Date.parse('2027-01-20T13:29:00+08:00'));
        await open();
        vi.setSystemTime(Date.parse('2027-01-20T13:35:00+08:00'));
        await wait(10_100);
        expect(text(one('deriv-asked'))).toContain('每 10 秒更新');
    });
});

describe('權證', () => {
    /** n 檔都符合預設條件的認購權證 */
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...WARRANTS_2330[2]!, code: String(40_000 + i).padStart(6, '0'), name: `台積電測試63購${i}`, strike_price: 2120 + i / 10 }));

    it('切過去才讀清單；預設條件、總數、履約價、價內外、天數、比例、買賣價差', async () => {
        await open('warrants');
        expect(m.warrants).toHaveBeenCalledTimes(1);
        expect(text(one('deriv-count'))).toBe('符合 8 檔（共 15 檔）。以股價 2,120（10:00）計算。');
        expect(codes('deriv-warrant')[0]).toBe('044850');
        const first = text(row('044850'));
        expect(first).toContain('台積電凱基63購01');
        expect(first).toContain('履約 2,146.48');
        expect(first).toContain('價外 1.2%');
        expect(first).toContain('剩 82 天');
        expect(first).toContain('比例 ');
        expect(first).toContain('買賣價差 5.0%');
        expect(first).toContain('量 5 張');
        expect(text(view!.toJSON())).not.toMatch(/隱含|推薦|最佳/);
    });

    it('盤中今天沒有成交的權證也寫買賣價差；收盤後不寫，並說明', async () => {
        table['044850'] = quote({ datetime: '2026-11-23T09:07:14', close: 0.79, buy_price: 0.17, sell_price: 0.18 });
        await open('warrants');
        expect(text(row('044850'))).toContain('今天沒有成交');
        expect(text(row('044850'))).toContain('買賣價差 5.6%');
        await act(async () => view!.unmount());
        resetSheetStackForTest();
        vi.setSystemTime(Date.parse('2026-12-25T20:00:00+08:00'));
        await open('warrants');
        expect(all('deriv-warrant').length).toBeGreaterThan(0);
        expect(all('deriv-spread')).toHaveLength(0);
        expect(text(one('deriv-warrants'))).toContain('只在交易時間顯示');
    });

    it('清單開著時重新連線，再點一檔沒開過的：交易頁仍有名稱與標的', async () => {
        await open('warrants');
        await act(async () => { m.contract.forEach(l => l({ action: 'RECONNECT', base_changed: true, security_type: null })); });
        await act(async () => { row('054460').props.onClick(); });
        primeKnownWarrant('054460');
        expect(m.cache.get('054460')).toMatchObject({ underlying_code: '2330', strike_price: 1874.06 });
        expect(m.remember.mock.calls[0]!.slice(2)).toEqual(['054460', '2330']);
    });

    it('熊證標出來，並說明碰到限制價會提前到期', async () => {
        await open('warrants');
        await act(async () => { view!.root.findAll(n => n.type === 'button' && text(n) === '認售')[0]!.props.onClick(); });
        await pick('deriv-moneyness', 'all');
        const bear = row('03726B');
        expect(text(bear.findAll(n => n.props['data-testid'] === 'deriv-mark')[0])).toBe('熊');
        expect(text(bear)).toContain('限制價 2,592.79');
        expect(text(one('deriv-warrants'))).toContain('提前到期');
    });

    it('一次 40 列，按顯示更多再 40 列；沒有 IntersectionObserver 時行情只查前 20 列', async () => {
        m.warrants.mockResolvedValue(many(100));
        await open('warrants');
        expect(all('deriv-warrant')).toHaveLength(PAGE);
        expect(text(one('deriv-more'))).toBe('顯示更多（還有 60 檔）');
        expect(sent().slice(1).map(l => l.length)).toEqual([20]);
        await press('deriv-more');
        expect(all('deriv-warrant')).toHaveLength(80);
        await press('deriv-more');
        expect(all('deriv-more')).toHaveLength(0);
        // 每檔最多每 15 秒一次
        await wait(1_000);
        const n = sent().length;
        await wait(WARRANT_REFRESH_MS - 4_000);
        expect(sent()).toHaveLength(n);
        // 時間差不多的合成一個請求：現貨和看得到的 20 列
        await wait(4_000);
        expect(sent().slice(n).map(l => l.length)).toEqual([21]);
    });

    it('股價跳動不改順序與篩選；按重新篩選才重算', async () => {
        await open('warrants');
        const before = codes('deriv-warrant');
        table[2330]!.close = 2400;
        await wait(WARRANT_REFRESH_MS + 500);
        expect(codes('deriv-warrant')).toEqual(before);
        expect(text(row('044850'))).toContain('價內 10.6%');
        await press('deriv-refresh');
        expect(codes('deriv-warrant')).not.toEqual(before);
        expect(text(one('deriv-count'))).toContain('以股價 2,400');
    });

    it('成交量排序：整批查一次後才排；昨天的量不算', async () => {
        table['035234'] = quote({ total_volume: 900 });
        table['034510'] = quote({ total_volume: 9_999, datetime: '2026-12-24T13:00:00' });
        await open('warrants');
        await pick('deriv-sort', 'volume');
        expect(all('deriv-warrants-waiting').length).toBeGreaterThan(0);
        await wait(2_000);
        expect(codes('deriv-warrant')[0]).toBe('035234');
        expect(codes('deriv-warrant').slice(0, 3)).not.toContain('034510');
        expect(text(one('deriv-count'))).toMatch(/成交量是 10:00:\d\d 查的/);
        // 看得到的 8 列查一次、整批查一次
        expect(sent().filter(l => l.length === 8)).toHaveLength(2);
    });

    it('關掉一小時後再打開：等新的股價才篩選，不用上次留下的', async () => {
        await open('warrants');
        const before = codes('deriv-warrant');
        await show(false);
        await wait(3600_000);
        expect(all('deriv-warrants')).toHaveLength(0);
        table[2330] = quote({ close: 2400, datetime: '2026-12-25T11:00:00' });
        await show(true);
        await wait(SETTLE_MS + 1_500);
        expect(text(one('deriv-count'))).toContain('以股價 2,400（11:00）計算');
        expect(codes('deriv-warrant')).not.toEqual(before);
    });

    it('面板開著、App 在背景：一下子就回來時順序不變，離開很久才用新的股價重算', async () => {
        await open('warrants');
        const before = codes('deriv-warrant');
        table[2330] = quote({ close: 2400 });
        await setVisible(false);
        await wait(BASIS_KEEP_MS / 2);
        await setVisible(true);
        await wait(2_000);
        expect(codes('deriv-warrant')).toEqual(before);
        await setVisible(false);
        await wait(BASIS_KEEP_MS);
        await setVisible(true);
        await wait(2_000);
        expect(text(one('deriv-count'))).toContain('以股價 2,400');
        expect(codes('deriv-warrant')).not.toEqual(before);
    });

    it('等待中的成交量查詢：改掉排序、切到股期或關面板後不再送出', async () => {
        for (const leave of [() => pick('deriv-sort', 'expiry'), () => press('deriv-tab-futures'), () => show(false)]) {
            await open('warrants');
            await wait(WARRANT_REFRESH_MS - 5_000);
            let release!: () => void;
            const usual = m.snapshots.getMockImplementation()!;
            m.snapshots.mockImplementationOnce(list => new Promise(r => { release = () => r(usual(list)); }));
            while (!release) await wait(500);
            const n = sent().length;
            await pick('deriv-sort', 'volume');
            await leave();
            await act(async () => { release(); });
            await wait(3_000);
            // 整批的是不含現貨的 8 檔
            expect(sent().slice(n).filter(l => l.length === 8 && !l.includes('2330'))).toEqual([]);
            await act(async () => view!.unmount());
            resetSheetStackForTest();
            resetWarrantFilterForTest();
        }
    });

    it('成交量沒有查到：寫明，按重試只再查一次整批並照成交量排', async () => {
        table['035234'] = quote({ total_volume: 900 });
        await open('warrants');
        m.snapshots.mockRejectedValueOnce(new Error('500'));
        await pick('deriv-sort', 'volume');
        await wait(2_000);
        expect(text(one('deriv-no-volume'))).toContain('現在依價內外排列');
        const n = sent().length;
        await wait(30_000);
        expect(sent()).toHaveLength(n);
        await press('deriv-feed-retry');
        await wait(3_000);
        expect(sent().slice(n).filter(l => l.length === 8 && !l.includes('2330'))).toHaveLength(1);
        expect(all('deriv-no-volume')).toHaveLength(0);
        expect(codes('deriv-warrant')[0]).toBe('035234');
        // 失敗後按［重新篩選］也只查一次整批
        m.snapshots.mockRejectedValueOnce(new Error('500'));
        await press('deriv-refresh');
        await wait(2_000);
        expect(all('deriv-no-volume').length).toBeGreaterThan(0);
        m.snapshots.mockReset().mockImplementation(async (list: { code: string }[]) => list.map(c => ({ code: c.code, ...(table[c.code] ?? quote()) })));
        await press('deriv-refresh');
        await wait(3_000);
        expect(sent().filter(l => l.length === 8 && !l.includes('2330'))).toHaveLength(1);
        expect(codes('deriv-warrant')[0]).toBe('035234');
    });

    it('暫緩收盤：收盤後還會再查一次，查到之前不說是最後的價格', async () => {
        vi.setSystemTime(Date.parse('2026-12-25T13:31:30+08:00'));
        table[2330] = quote({ close: 2120, datetime: '2026-12-25T13:24:50' });
        await open('warrants');
        expect(text(one('deriv-asked'))).toContain('稍後再查一次收盤價');
        table[2330] = quote({ close: 2130, datetime: '2026-12-25T13:33:00' });
        await wait(5 * 60_000);
        expect(text(one('deriv-asked'))).toContain('非交易時間不更新');
        await press('deriv-refresh');
        expect(text(one('deriv-count'))).toContain('以股價 2,130（13:33）');
    });

    it('符合的太多：不查成交量，請使用者縮小範圍', async () => {
        m.warrants.mockResolvedValue(many(501));
        await open('warrants');
        await pick('deriv-sort', 'volume');
        await wait(3_000);
        expect(text(one('deriv-too-many'))).toContain('目前符合 501 檔');
        expect(Math.max(...sent().map(l => l.length))).toBeLessThan(50);
        expect(all('deriv-warrant')).toHaveLength(PAGE);
    });

    it('行情查不到：用今天的參考價篩選並說明；連參考價都沒有時不篩價內外', async () => {
        m.snapshots.mockRejectedValue(new Error('500'));
        await open('warrants');
        expect(text(one('deriv-count'))).toContain('以參考價 2,120（沒有可用的成交價）計算');
        // 重試查到股價後就換成股價
        const down = m.snapshots.getMockImplementation()!;
        m.snapshots.mockImplementation(async (list: { code: string }[]) => list.map(c => ({ code: c.code, ...(table[c.code] ?? quote()) })));
        await press('deriv-feed-retry');
        await wait(2_000);
        expect(text(one('deriv-count'))).toContain('以股價 2,120（10:00）計算');
        m.snapshots.mockImplementation(down);
        await act(async () => view!.unmount());
        resetSheetStackForTest();
        await open('warrants', { ...stock, update_date: '2026-12-20' });
        expect(text(one('deriv-count'))).toContain('沒有股價');
        expect(codes('deriv-warrant')).toContain('030157');
        expect(all('deriv-money')).toHaveLength(0);
    });

    it('點一列把全部符合的（不只顯示的 40 檔）交給上一檔／下一檔', async () => {
        m.warrants.mockResolvedValue(many(100));
        await open('warrants');
        await act(async () => { row('040001').props.onClick(); });
        expect(m.remember.mock.calls[0]![1]).toHaveLength(100);
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: '040001' });
        expect(m.ticket).not.toHaveBeenCalled();
    });

    it('已知沒有股期時直接開權證；讀取失敗可重試、沒有權證時說明', async () => {
        m.futures.mockResolvedValue([]);
        await loadStockFutures('2330');
        m.warrants.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce([]);
        await open();
        expect(text(one('deriv-warrants-error'))).toContain('清單讀取失敗');
        await press('deriv-warrants-error-retry');
        await wait(0);
        expect(all('deriv-warrants-empty').length).toBeGreaterThan(0);
    });
});
