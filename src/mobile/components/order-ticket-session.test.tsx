// 下單面板的價格時段（上游 #659、#674）：選擇權夜盤不用日盤的漲跌停與參考價；這個時段已開盤但還沒成交時，
// 上一個時段的成交價不當現價、不自動帶入；跨過開盤時刻不改價格欄。以 vi.mock 隔離，不打任何 API。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    contract: null as unknown,
    quote: undefined as unknown,
    oddQuote: undefined as unknown,
    snapshot: undefined as { datetime?: string } | undefined,
    submit: vi.fn(),
}));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: (code: string | null) => (code ? h.contract : undefined),
    ensureContract: () => Promise.resolve(h.contract),
    getCachedContract: () => h.contract,
}));
vi.mock('../../hooks/use-stream', () => ({
    useQuote: (code: string | null, o?: { oddLot?: boolean }) => (code ? (o?.oddLot ? h.oddQuote : h.quote) : undefined),
    useTradingLive: () => true,
    useStreamStatus: () => 'live',
}));
// 手機的節流行情 hook 沿用上面的 useQuote 假實作（節流與篩選見 hooks/use-paced-quote.test.ts）
vi.mock('../hooks/use-paced-quote', async importOriginal => {
    const { useQuote } = await import('../../hooks/use-stream');
    return { ...await importOriginal<typeof import('../hooks/use-paced-quote')>(), usePacedQuote: useQuote, useTickQuote: (code: string) => useQuote(code, { narrow: true }) };
});
// 與 lib 相同：since 之前的快照只在 latest
vi.mock('../../hooks/use-display-book', () => ({
    useSnapshotBaseline: (_c: string, _s: unknown, contract: unknown, since: number) => ({
        snapshot: h.snapshot && Date.parse(`${h.snapshot.datetime!.replace(' ', 'T')}+08:00`) >= since ? h.snapshot : undefined,
        latest: h.snapshot,
        contract,
    }),
}));
const accounts = vi.hoisted(() => {
    const base = { signed: true, person_id: '', username: '', broker_id: '9A95', account_id: '0123456' };
    return { S: { ...base, account_type: 'S' }, F: { ...base, account_type: 'F' } };
});
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ accounts: [], selectedStock: accounts.S, selectedFutures: accounts.F, loaded: true, loadError: false }) }));
vi.mock('../../lib/order-account', () => ({ captureSelectedAccount: (t: 'S' | 'F') => accounts[t] }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/esun', () => ({ isEsunAccount: () => false }));
vi.mock('../../lib/order-route', () => ({ esunStockLegProblem: () => null }));
vi.mock('../../lib/risk', () => ({ checkOrderAllowed: () => null, useRiskSettings: () => ({}), dailyLossLimitReached: () => false }));
vi.mock('../../lib/conditional/exit-intent', () => ({ manualExitCheck: () => null }));
vi.mock('../../lib/trade', () => ({ notify: vi.fn(), OrderConfirmCancelled: class extends Error {} }));
vi.mock('../../lib/order-outcome', () => ({ reconcileAfterUnknownOutcome: vi.fn() }));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: h.submit }));
vi.mock('./route-badge', () => ({ useOrderRoute: () => ({ esun: false, broker: '永豐', simulation: true }), RouteBadge: () => null }));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: () => 'A' }));
vi.mock('../../lib/trading-state', () => {
    const state = { trades: [], positions: [], queries: { positions: { updatedAt: 1 }, orders: { updatedAt: 1 } } };
    return { getTradingState: () => state, subscribeTradingState: () => () => undefined };
});
vi.mock('./ticket/ticket-info', () => ({ TicketInfo: () => null }));
vi.mock('./depth-ladder', () => ({ DepthLadder: () => null }));

import { OrderConfirmCancelled } from '../../lib/trade';
import { ODD_LOT_WAITING } from '../../lib/odd-lot';
import { SESSION_PROOF_WAIT_MS, TICKET_TEXT } from '../hooks/use-mobile-ticket';
import { closeTicket, openTicket, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { NO_SESSION_VALUES_NOTE, OrderTicketSheet, WAITING_QUOTE, WAITING_TRADE } from './order-ticket-sheet';

/** 台北時間 → 毫秒（2026-12-23 是星期三，12-25 國定假日） */
const tpe = (d: number, hh: number, mi: number, s = 0) => Date.UTC(2026, 11, d, hh - 8, mi, s);
const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 100, limit_up: 110, limit_down: 90, day_trade: 'Yes', update_date: '2026/12/23' };
const option = { code: 'TXO22800L6', name: '台指選擇權', security_type: 'OPT', exchange: 'TAIFEX', target_code: null, root: 'TXO', category: 'TXO', underlying_kind: 'I', reference: 200, limit_up: 2480, limit_down: 1, day_trade: '', multiplier: 50, tick: 1, update_date: '2026/12/23' };
const futures = { ...option, code: 'TXFL6', name: '台指期', security_type: 'FUT', root: 'TXF', category: 'TXF', reference: 22800, limit_up: 25080, limit_down: 20520, multiplier: 200 };
const deal = (date: string, time: string, close: string) => ({ date: `2026/12/${date}`, time, close, volume: 1, total_volume: 10 });
const book = (date: string, time: string, bid: string, ask: string) => ({ date: `2026/12/${date}`, time, bid_price: [bid], ask_price: [ask], bid_volume: [1], ask_volume: [1] });

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer | undefined;
const byTestId = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const textAt = (id: string) => (byTestId(id)[0] ? text(byTestId(id)[0]!) : null);
const price = () => byTestId('ticket-price')[0]!.props.value as string;
/** 快捷價鍵：無障礙名稱以標籤開頭 */
const chip = (label: string) => view!.root.findAllByType('button').find(b => String(b.props['aria-label'] ?? '').startsWith(label))!;
const chipOff = (label: string) => !!(chip(label).props.disabled || chip(label).props['aria-disabled']);
const pick = (label: string) => act(async () => { chip(label).props.onClick(); });
const type = (v: string) => act(async () => { byTestId('ticket-price')[0]!.props.onChange({ target: { value: v }, currentTarget: { value: v } }); });
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const rerender = () => act(async () => { view!.update(createElement(OrderTicketSheet)); });

async function open(contract: { code: string }, at: number, extra: { lot?: 'IntradayOdd' } = {}) {
    vi.setSystemTime(at);
    h.contract = contract;
    await act(async () => { view = create(createElement(OrderTicketSheet)); });
    await act(async () => { openTicket({ code: contract.code, action: 'Buy', ...extra }); });
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetMobileUiForTest();
    setResumeGateForTest({ state: 'ready', resumeSeq: 0, staleAcknowledged: false });
    h.quote = h.oddQuote = h.snapshot = undefined;
    h.submit.mockReset().mockResolvedValue({ order: { id: 'x' }, status: { status: 'Submitted' } });
});
afterEach(async () => {
    await act(async () => { closeTicket(); view?.unmount(); });
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('訂閱中斷過的五檔', () => {
    it('買一、賣一停用，也不當零股價；只用來證明已開盤；新的五檔到了才能點', async () => {
        const oldBook = book('23', '10:01:00', '99', '101');
        h.quote = { oldBook };
        h.oddQuote = { oldBook };
        await open(stock, tpe(23, 10, 20));
        expect([chipOff('買一'), chipOff('賣一')]).toEqual([true, true]);
        expect(textAt('ticket-quote-waiting')).toBe(WAITING_TRADE); // 今天開過盤，只是還沒成交
        h.quote = { bidask: book('23', '10:20:01', '95', '96') };
        await rerender();
        expect([chipOff('買一'), chipOff('賣一')]).toEqual([false, false]);
        await pick('買一');
        expect(price()).toBe('95');
    });

    it('盤中零股：舊的零股五檔不當零股價', async () => {
        h.oddQuote = { oldBook: book('23', '10:01:00', '99', '101') };
        await open(stock, tpe(23, 10, 20), { lot: 'IntradayOdd' });
        expect([chipOff('買一'), chipOff('賣一'), chipOff('成交')]).toEqual([true, true, true]);
        expect(textAt('ticket-live-price')).toContain(ODD_LOT_WAITING);
    });
});

describe('選擇權夜盤的漲跌停與參考價（#659）', () => {
    it('日盤照用；15:00 起停用漲停、跌停、平盤並說明，不必等報價；價格欄不變', async () => {
        h.quote = { tick: deal('23', '14:59:00', '210') };
        await open(option, tpe(23, 14, 59));
        expect([chipOff('漲停'), chipOff('跌停'), chipOff('平盤')]).toEqual([false, false, false]);
        expect(byTestId('ticket-no-session-values')).toHaveLength(0);
        await pick('平盤');
        expect(price()).toBe('200');
        await advance(60_000);
        expect([chipOff('漲停'), chipOff('跌停'), chipOff('平盤')]).toEqual([true, true, true]);
        expect(chip('漲停').props['aria-label']).toContain(NO_SESSION_VALUES_NOTE);
        expect(textAt('ticket-no-session-values')).toBe(NO_SESSION_VALUES_NOTE);
        expect(price()).toBe('200');
    });

    it('按下的當下已經是夜盤：畫面還沒更新也不帶日盤的漲停', async () => {
        h.quote = { tick: deal('23', '14:59:00', '210') };
        await open(option, tpe(23, 14, 59, 59));
        const stale = chip('漲停').props.onClick as () => void;
        vi.setSystemTime(tpe(23, 15, 0));
        await act(async () => { stale(); });
        expect(price()).toBe('210');
    });

    it('夜盤沒有任何行情：不帶日盤參考價，步進也不帶；自己輸入的價超出日盤漲跌停照樣可以送', async () => {
        await open(option, tpe(23, 20, 0));
        await advance(SESSION_PROOF_WAIT_MS);
        expect(price()).toBe('');
        expect(textAt('ticket-quote-price')).toBe('—');
        await act(async () => { view!.root.findAllByType('button').find(b => b.props['aria-label'] === '價格加一檔')!.props.onClick?.(); });
        expect(price()).toBe('');
        await type('2600');
        expect(textAt('ticket-problem')).toBeNull();
        expect(byTestId('ticket-preview')[0]!.props['aria-disabled'] ?? byTestId('ticket-preview')[0]!.props.disabled ?? false).toBe(false);
    });

    it.each([['期貨', futures, '25080'], ['股票', stock, '110']] as const)('%s夜晚照舊有漲跌停與平盤', async (_n, c, up) => {
        h.quote = { tick: deal('23', '13:24:00', String(c.reference)) };
        await open(c, tpe(23, 20, 0));
        expect(byTestId('ticket-no-session-values')).toHaveLength(0);
        await pick('漲停');
        expect(price()).toBe(up);
        await pick('平盤');
        expect(price()).toBe(String(c.reference));
    });

    it('股票超出漲跌停照舊擋下', async () => {
        await open(stock, tpe(23, 10, 0));
        await type('111');
        expect(textAt('ticket-problem')).toContain(TICKET_TEXT.priceRange);
    });
});

describe('上一個時段的成交價不當現價（#674）', () => {
    it('已開盤還沒成交：成交停用、顯示等待成交；帶入參考價並標示來源；第一筆成交後補帶一次', async () => {
        h.snapshot = { datetime: '2026-12-23 13:30:00', close: 105 } as never;
        h.quote = { tick: deal('23', '13:24:00', '105'), bidask: book('24', '09:00:03', '99.5', '100.5') };
        await open({ ...stock, update_date: '2026/12/24' } as never, tpe(24, 9, 0, 5));
        expect(price()).toBe('100');
        expect(textAt('ticket-price-source')).toContain('參考價');
        expect(textAt('ticket-live-price')).toContain(WAITING_TRADE);
        expect(textAt('ticket-quote-waiting')).toBe(WAITING_TRADE);
        expect(textAt('ticket-quote-price')).toBe('100.0');
        expect(chipOff('成交')).toBe(true);
        await advance(SESSION_PROOF_WAIT_MS);
        expect(price()).toBe('100');
        h.quote = { tick: deal('24', '09:01:00', '101') };
        await rerender();
        expect(price()).toBe('101');
        expect(chipOff('成交')).toBe(false);
        expect(byTestId('ticket-quote-waiting')).toHaveLength(0);
    });

    it('開啟時行情還沒到：先不帶上一個時段的價；五檔到了就是等待成交', async () => {
        h.snapshot = { datetime: '2026-12-23 13:30:00', close: 105 } as never;
        await open(stock, tpe(24, 9, 0, 5));
        expect(price()).toBe('100');
        h.quote = { bidask: book('24', '09:00:03', '99.5', '100.5') };
        await rerender();
        await advance(SESSION_PROOF_WAIT_MS * 2);
        expect(price()).toBe('100');
        expect(chipOff('成交')).toBe(true);
    });

    it('選擇權夜盤開盤後未成交：價格欄留空，不帶日盤的成交或參考價', async () => {
        h.quote = { tick: deal('23', '13:44:00', '210'), bidask: book('23', '15:00:02', '180', '190') };
        await open(option, tpe(23, 15, 0, 5));
        await advance(SESSION_PROOF_WAIT_MS);
        expect(price()).toBe('');
        expect(chipOff('成交')).toBe(true);
        expect(textAt('ticket-problem')).toContain(TICKET_TEXT.priceRequired);
        await pick('賣一');
        expect(price()).toBe('190');
    });

    it('還沒開盤、試撮中：照舊用最近一個時段的收盤', async () => {
        h.snapshot = { datetime: '2026-12-23 13:30:00', close: 105 } as never;
        h.quote = { tick: { ...deal('24', '08:50:00', '118'), simtrade: true } };
        await open(stock, tpe(24, 8, 50));
        expect(price()).toBe('105');
        expect(textAt('ticket-price-source')).toContain('快照收盤');
        expect(chipOff('成交')).toBe(false);
    });

    it('國定假日沒開盤：確認沒有行情後帶入最近一個時段的價', async () => {
        h.snapshot = { datetime: '2026-12-24 13:30:00', close: 105 } as never;
        await open(stock, tpe(25, 10, 0));
        expect(chipOff('成交')).toBe(true);
        expect(textAt('ticket-live-price')).toContain(WAITING_QUOTE);
        expect(textAt('ticket-quote-price')).toBe('100.0'); // 參考價，不是 105
        expect(price()).toBe('100');
        await advance(SESSION_PROOF_WAIT_MS);
        expect(price()).toBe('105');
        expect(textAt('ticket-price-source')).toContain('上一時段的價');
        expect(textAt('ticket-live-price')).toContain('上一時段的價');
        expect(textAt('ticket-quote-price')).toContain('105');
        await pick('成交');
        expect(price()).toBe('105');
        expect(byTestId('ticket-price-source')).toHaveLength(0);
    });

    describe('行情比 SESSION_PROOF_WAIT_MS 慢：先帶入上一時段的價', () => {
        const OLD = deal('23', '13:24:00', '105');
        const slow = async (contract: { code: string } = stock, at = tpe(24, 9, 0, 5), old = OLD) => {
            h.quote = { tick: old };
            await open(contract, at);
            await advance(SESSION_PROOF_WAIT_MS);
            expect(price()).toBe(String(Number(old.close)));
        };
        const depth = async () => { h.quote = { tick: OLD, bidask: book('24', '09:00:08', '99.5', '100.5') }; await rerender(); };
        const trade = async (p: string) => { h.quote = { tick: deal('24', '09:01:00', p) }; await rerender(); };
        const preview = () => act(async () => { byTestId('ticket-preview')[0]!.props.onClick(); });

        it('來源是舊成交也有提示；五檔到達改回參考價；第一筆成交補帶一次，之後不跟價', async () => {
            await slow();
            expect(textAt('ticket-price-source')).toContain('上一時段的價');
            await depth();
            expect(price()).toBe('100');
            expect(textAt('ticket-price-source')).toContain('參考價');
            expect(chipOff('成交')).toBe(true);
            await trade('101');
            expect(price()).toBe('101');
            expect(byTestId('ticket-price-source')).toHaveLength(0);
            await trade('102');
            expect(price()).toBe('101');
        });

        it('五檔沒到、成交先到：直接補帶本時段的成交', async () => {
            await slow();
            await trade('101');
            expect(price()).toBe('101');
        });

        it.each([
            ['輸入', () => type('98'), '98'],
            ['點選舊價', () => pick('成交'), '105'],
            ['步進', () => act(async () => { view!.root.findAllByType('button').find(b => b.props['aria-label'] === '價格加一檔')!.props.onClick(); }), '105.5'],
        ] as const)('使用者%s過：都不變', async (_n, act1, kept) => {
            await slow();
            await act1();
            expect(price()).toBe(kept);
            await depth();
            expect(price()).toBe(kept);
            await trade('101');
            expect(price()).toBe(kept);
        });

        it('確認面板開著時不變；取消之後也不變，提示保留', async () => {
            let cancel!: (e: Error) => void;
            h.submit.mockReturnValue(new Promise((_r, reject) => { cancel = reject; }));
            await slow();
            await preview();
            expect(h.submit).toHaveBeenCalledTimes(1);
            expect(h.submit.mock.calls[0]![0]).toMatchObject({ price: 105 });
            await depth();
            await trade('101');
            expect(price()).toBe('105');
            await act(async () => { cancel(new OrderConfirmCancelled()); });
            await depth();
            await trade('102');
            expect(price()).toBe('105');
            expect(textAt('ticket-price-source')).toContain('上一時段的價');
        });

        it('選擇權夜盤：五檔到達後清空，第一筆成交再帶入', async () => {
            const old = deal('23', '13:44:00', '210');
            await slow(option, tpe(23, 15, 0, 5), old);
            h.quote = { tick: old, bidask: book('23', '15:00:08', '180', '190') };
            await rerender();
            expect(price()).toBe('');
            expect(byTestId('ticket-price-source')).toHaveLength(0);
            h.quote = { tick: deal('23', '15:01:00', '185') };
            await rerender();
            expect(price()).toBe('185');
        });
    });

    it.each([['自動帶入', null, '105'], ['使用者輸入', '98', '98']] as const)('開著面板跨過 09:00：%s的價格不變，成交改為等待成交', async (_n, typed, kept) => {
        h.snapshot = { datetime: '2026-12-23 13:30:00', close: 105 } as never;
        h.quote = { tick: { ...deal('24', '08:59:55', '118'), simtrade: true }, bidask: { ...book('24', '08:59:55', '100', '101'), simtrade: true } };
        await open(stock, tpe(24, 8, 59, 58));
        if (typed) await type(typed);
        expect(price()).toBe(kept);
        await advance(2000);
        expect(textAt('ticket-live-price')).toContain(WAITING_TRADE);
        expect(chipOff('成交')).toBe(true);
        h.quote = { tick: deal('24', '09:00:10', '107') };
        await rerender();
        await advance(SESSION_PROOF_WAIT_MS);
        expect(price()).toBe(kept);
        await pick('成交');
        expect(price()).toBe('107');
    });

    it('盤中零股：昨天的零股成交不當現價，有零股委買賣就用零股價；都沒有是等待零股行情；不退回整股', async () => {
        h.quote = { tick: deal('24', '09:05:00', '101') };
        h.oddQuote = { tick: deal('23', '13:20:00', '105'), bidask: book('24', '09:05:00', '100', '101') };
        await open(stock, tpe(24, 9, 5), { lot: 'IntradayOdd' });
        expect(price()).toBe('');
        expect(textAt('ticket-live-price')).toContain('100.5');
        h.oddQuote = { tick: deal('23', '13:20:00', '105'), bidask: { ...book('24', '09:05:00', '0', '0') } };
        await rerender();
        expect(textAt('ticket-live-price')).toContain(ODD_LOT_WAITING);
        expect(chipOff('成交')).toBe(true);
        // 還沒開盤：昨天的零股成交照舊
        vi.setSystemTime(tpe(24, 8, 20));
        h.oddQuote = { tick: deal('23', '13:20:00', '105') };
        await rerender();
        expect(textAt('ticket-live-price')).toContain('105');
        // 假日：先等零股行情，確定沒有才顯示上一時段的
        vi.setSystemTime(tpe(25, 10, 0));
        await rerender();
        expect(chipOff('成交')).toBe(true);
        await advance(SESSION_PROOF_WAIT_MS);
        expect(chipOff('成交')).toBe(false);
        expect(textAt('ticket-live-price')).toContain('零股上一時段的價');
    });
});
