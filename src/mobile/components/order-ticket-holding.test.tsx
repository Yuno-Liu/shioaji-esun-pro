// 下單面板：持有與可賣、「全部／一半」、盤中零股用金額算股數、記住上次的單位、期權保證金與到期日。
// 平倉判斷用真的 lib/conditional/exit-intent；交易狀態由測試直接給，不打任何 API、不開連線。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
    const base = { signed: true, person_id: '', username: '', broker_id: '9A95', account_id: '0123456' };
    return {
        accounts: { S: { ...base, account_type: 'S' }, F: { ...base, account_type: 'F' } },
        contract: null as unknown, live: true, privMoney: false, simulation: false as boolean | undefined,
        state: {} as Record<string, unknown>, listeners: new Set<() => void>(), submit: vi.fn(),
    };
});
vi.mock('../../lib/contracts-cache', () => ({
    useContract: (code: string | null) => ((h.contract as { code: string }).code === code ? h.contract : undefined),
    ensureContract: () => Promise.resolve(h.contract), getCachedContract: () => h.contract,
}));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => h.live, useStreamStatus: () => 'live' }));
vi.mock('../hooks/use-paced-quote', () => ({
    sameBest: () => true, useTickQuote: () => undefined,
    usePacedQuote: (code: string | null, o?: { oddLot?: boolean }) => (code && !o?.oddLot ? { tick: { close: '100' } } : undefined),
}));
vi.mock('../hooks/use-live-snapshot', () => ({ useLiveSnapshot: () => ({ snapshot: undefined, loading: false }) }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ accounts: [], selectedStock: h.accounts.S, selectedFutures: h.accounts.F, loaded: true, loadError: false }) }));
vi.mock('../../lib/order-account', () => ({ captureSelectedAccount: (t: 'S' | 'F') => h.accounts[t] }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/esun', () => ({ isEsunAccount: () => false }));
vi.mock('../../lib/order-route', () => ({ esunStockLegProblem: () => null }));
vi.mock('../../lib/risk', () => ({ checkOrderAllowed: () => null, useRiskSettings: () => ({}), dailyLossLimitReached: () => true }));
vi.mock('../../lib/trade', () => ({ notify: vi.fn(), OrderConfirmCancelled: class extends Error { readonly mutationNotStarted = true; } }));
vi.mock('../../lib/order-outcome', () => ({ reconcileAfterUnknownOutcome: vi.fn() }));
vi.mock('../../lib/privacy', () => ({
    usePrivacyMode: () => false, usePrivacyMoney: () => h.privMoney,
    maskMoney: (t: string, on: boolean) => (on ? '•••••' : t), secretMoney: (t: string) => t,
}));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: h.submit }));
vi.mock('./route-badge', () => ({ useOrderRoute: () => ({ esun: false, broker: '永豐', simulation: h.simulation }), RouteBadge: () => null }));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: () => 'A' }));
vi.mock('../../lib/shioaji', () => ({ fetchTradingLimits: () => new Promise(() => undefined) }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => h.state, subscribeTradingState: (l: () => void) => { h.listeners.add(l); return () => { h.listeners.delete(l); }; },
    positionRowsCurrent: () => true, positionRowsUnconfirmed: () => false,
}));
vi.mock('./depth-ladder', () => ({ DepthLadder: () => null }));

import { OrderConfirmCancelled } from '../../lib/trade';
import { notStarted } from '../lib/errors';
import { closeTicket, openTicket, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { rememberTicketLot } from '../lib/ticket-lot-memory';
import { resetUnsettledForTest, trackUnsettled } from '../lib/unsettled';
import { ODD_LOT_MEMORY_NOTE, OrderTicketSheet } from './order-ticket-sheet';
import { MIXED_TEXT } from '../lib/ticket-holding';
import { HOLDING_TEXT } from './ticket/ticket-holding';
import { ODD_AMOUNT_TEXT } from './ticket/ticket-odd-amount';

const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 100, limit_up: 110, limit_down: 90, day_trade: 'Yes', update_date: '' };
const future = { code: 'TXFA7', name: '台指期', security_type: 'FUT', exchange: 'TAIFEX', target_code: null, reference: 100, limit_up: 110, limit_down: 90, day_trade: '', multiplier: 200, tick: 1, update_date: '', last_trading_date: '2099/01/20' };
const good = { updatedAt: 1, needsReconcile: false, error: null, reasons: [] };
const cash = (quantity: number, over: object = {}) => ({ account: h.accounts.S, code: '2330', direction: 'Buy', cond: 'Cash', quantity, ...over });
const selling = (quantity: number) => ({
    account: h.accounts.S, contract: { code: '2330' }, order: { id: 'w', action: 'Sell', price: 1, quantity, order_lot: 'Common', order_cond: 'Cash' },
    status: { status: 'Submitted', order_ts: Date.now() / 1000, deal_quantity: 0, cancel_quantity: 0, deals: [] },
});

let view: ReactTestRenderer | undefined;
const store = new Map<string, string>();
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const at = (id: string) => (all(id)[0] ? text(all(id)[0]!) : null);
const qty = () => all('ticket-qty')[0]!.props.value as string;
const press = (id: string) => act(async () => { all(id)[0]!.props.onClick(); });
const click = (label: string) => act(async () => { view!.root.findAllByType('button').find(b => text(b).trim() === label)!.props.onClick(); });
const type = (id: string, value: string) => act(async () => { all(id)[0]!.props.onChange({ target: { value } }); });
const publish = (patch: object) => act(async () => { h.state = { ...h.state, ...patch }; h.listeners.forEach(l => l()); });
async function open(req: Partial<Parameters<typeof openTicket>[0]> = {}) {
    await act(async () => { openTicket({ code: (h.contract as { code: string }).code, action: 'Sell', source: 'button', ...req }); });
    if (!view) await act(async () => { view = create(createElement(OrderTicketSheet)); });
}
const reopen = async (req: Partial<Parameters<typeof openTicket>[0]> = {}) => { await act(async () => { closeTicket(); }); await open(req); };
/** 盤中零股、整股：哪一個被選著 */
const lot = () => ['整股', '零股'].find(l => view!.root.findAllByType('button').find(b => text(b).trim() === l)!.props['aria-pressed'] === true);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // 可賣數量看現在是不是 14:30 後：固定在台北 10:00
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 24, 2) });
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
    resetMobileUiForTest();
    resetUnsettledForTest();
    setResumeGateForTest({ state: 'ready', resumeSeq: 0, staleAcknowledged: false });
    Object.assign(h, { contract: stock, live: true, privMoney: false, simulation: false });
    h.state = { positions: [cash(3500)], trades: [], positionIssues: [], loading: false, positionStatusByAccount: { 'S:9A95:0123456': 'ready', 'F:9A95:0123456': 'ready' }, queries: { positions: good, orders: good, account: good } };
    h.submit.mockReset().mockResolvedValue({ order: { id: 'x' }, status: { status: 'Submitted' } });
});
afterEach(async () => {
    await act(async () => { view?.unmount(); });
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('持有與可賣', () => {
    it('賣出顯示持有、委託中與可賣；全部、一半只改數量，不送單', async () => {
        h.state = { ...h.state, trades: [selling(1)] };
        await open();
        expect(at('ticket-holding')).toContain('現股 3張+500股・可賣 2張+500股');
        expect(at('ticket-holding')).toContain('委託中 1張');
        await press('ticket-exit-all');
        expect(qty()).toBe('2');
        await press('ticket-exit-half');
        expect(qty()).toBe('1');
        await click('零股');
        await press('ticket-exit-half');
        expect(qty()).toBe('1'); // 2,500 股的一半超過 999 股：停用
        expect(all('ticket-exit-half')[0]!.props.disabled).toBe(true);
        expect(at('ticket-exit-reason')).toContain('999');
        expect(h.submit).not.toHaveBeenCalled();
    });

    it('今天買進的：不能當沖就不算並寫明；可當沖提醒帳戶資格；沒有標示寫無法確認', async () => {
        h.contract = { ...stock, day_trade: 'No' };
        const bought = { ...selling(1), order: { id: 'b', action: 'Buy', price: 1, quantity: 1, order_lot: 'Common', order_cond: 'Cash' }, status: { ...selling(1).status, status: 'Filled', deal_quantity: 1 } };
        h.state = { ...h.state, trades: [bought] };
        await open();
        expect(at('ticket-holding')).toContain('可賣 2張+500股');
        expect(at('ticket-holding')).toContain('未計今天買進的 1張（這檔不能當沖）');
        h.contract = stock;
        await reopen();
        expect(at('ticket-holding')).toContain('可賣 3張+500股');
        expect(at('ticket-holding')).toContain(HOLDING_TEXT.dayTrade);
        await click('零股');
        expect(at('ticket-holding')).toContain('可賣 2張+500股');
        expect(at('ticket-holding')).toContain('未計今天買進的 1張（零股不能當沖）');
        h.contract = { ...stock, day_trade: '' };
        await reopen();
        expect(at('ticket-holding')).toContain('可賣 2張+500股');
        expect(at('ticket-holding')).toContain('另有 1張 可能是今天買進的，無法確認能不能賣');
        expect(at('ticket-holding')).not.toContain('未計');
    });

    /** 今天買進 500 股零股 */
    const boughtOdd = () => ({ ...selling(500), order: { id: 'b', action: 'Buy', price: 1, quantity: 500, order_lot: 'IntradayOdd', order_cond: 'Cash' }, status: { ...selling(500).status, status: 'Filled', deal_quantity: 500 } });

    it('14:30 後：今天買進的可以帶入，寫明下一個交易日才能賣；不知道成交時間的寫無法確認', async () => {
        const bought = boughtOdd();
        h.state = { ...h.state, positions: [cash(500)], trades: [bought] };
        vi.setSystemTime(Date.UTC(2026, 11, 24, 12)); // 台北 20:00
        await open({ lot: 'IntradayOdd' });
        expect(at('ticket-holding')).toContain('可賣 500股含今天買進的 500股，下一個交易日才能賣');
        await press('ticket-exit-all');
        expect(qty()).toBe('500');
        await publish({ trades: [{ ...bought, status: { ...bought.status, order_ts: Date.UTC(2026, 11, 23, 12) / 1000 } }] });
        expect(at('ticket-holding')).toContain('含 500股 可能是今天買進的，無法確認；是的話下一個交易日才能賣');
        h.privMoney = true;
        await publish({ trades: [bought] });
        expect(at('ticket-holding')).not.toMatch(/\d/);
    });

    it('虧損上限已到：平倉說明不寫可平數量，也不說可以送出（今天買進的零股、期貨多空並存）', async () => {
        h.state = { ...h.state, positions: [cash(500)], trades: [boughtOdd()] };
        await open({ lot: 'IntradayOdd' });
        await type('ticket-price', '100');
        await type('ticket-qty', '500');
        expect(at('ticket-holding')).toContain('可賣 0股未計今天買進的 500股（零股不能當沖）');
        expect(at('ticket-exit-note')).toContain('這筆是平倉，不受虧損上限限制');
        expect(at('ticket-exit-note')).not.toMatch(/可平|可以送出|\d/);
        h.contract = future;
        const side = (direction: string, quantity: number) => ({ account: h.accounts.F, code: 'TXFA7', direction, quantity });
        h.state = { ...h.state, positions: [side('Buy', 3), side('Sell', 1)], trades: [] };
        await reopen();
        expect(at('ticket-holding')).toContain(MIXED_TEXT);
        expect(at('ticket-exit-note')).toContain('不受虧損上限限制');
        expect(at('ticket-exit-note')).not.toMatch(/可平|可以送出|\d/);
    });

    it('權證今天買進的可以賣，兩顆鍵可用', async () => {
        h.contract = { ...stock, code: '030392', security_type: 'WRT', day_trade: '' };
        const bought = { ...selling(5), contract: { code: '030392' }, order: { id: 'b', action: 'Buy', price: 1, quantity: 5, order_lot: 'Common', order_cond: 'Cash' }, status: { ...selling(5).status, status: 'Filled', deal_quantity: 5 } };
        h.state = { ...h.state, positions: [cash(5000, { code: '030392' })], trades: [bought] };
        await open();
        expect(at('ticket-holding')).toMatch(/^現股 5張・可賣 5張/);
        expect(at('ticket-holding')).not.toContain('今天');
        await press('ticket-exit-all');
        expect(qty()).toBe('5');
    });

    it('期貨多空並存：寫出兩邊，兩顆鍵停用；選新倉就沒有鍵', async () => {
        h.contract = future;
        const side = (direction: string, quantity: number) => ({ account: h.accounts.F, code: 'TXFA7', direction, quantity });
        h.state = { ...h.state, positions: [side('Buy', 3), side('Sell', 1)] };
        await open();
        expect(at('ticket-holding')).toContain(`多單 3 口・空單 1 口${MIXED_TEXT}`);
        expect([all('ticket-exit-all')[0]!.props.disabled, all('ticket-exit-half')[0]!.props.disabled]).toEqual([true, true]);
        await press('ticket-exit-all');
        expect(qty()).toBe('1');
        await click('新倉');
        expect(all('ticket-exit-all')).toHaveLength(0);
    });

    it('買進（不是了結）只顯示持有，沒有鍵；沒有持有照實寫', async () => {
        await open({ action: 'Buy' });
        expect(at('ticket-holding')).toContain('現股 3張+500股');
        expect(all('ticket-exit-all')).toHaveLength(0);
        await publish({ positions: [] });
        expect(at('ticket-holding')).toBe(`${HOLDING_TEXT.none}現股`);
    });

    it('按下時以當下的持倉重算', async () => {
        await open();
        h.state = { ...h.state, positions: [cash(1000)] }; // 已變動，畫面還沒重繪
        await press('ticket-exit-all');
        expect(qty()).toBe('1');
        h.state = { ...h.state, queries: { positions: { ...good, needsReconcile: true }, orders: good, account: good } };
        await type('ticket-qty', '7');
        await press('ticket-exit-all');
        expect(qty()).toBe('7');
    });

    it.each<[string, () => unknown]>([
        ['持倉待對帳', () => publish({ queries: { positions: { ...good, needsReconcile: true }, orders: good, account: good } })],
        ['這個帳戶還在讀', () => publish({ positionStatusByAccount: { 'S:9A95:0123456': 'loading' } })],
        ['委託還在讀', () => publish({ loading: true })],
        ['委託還沒讀過', () => publish({ queries: { positions: good, orders: { ...good, updatedAt: null }, account: good } })],
        ['有結果未知的委託', () => act(async () => { trackUnsettled('outcome', ''); })],
        ['資料可能過期（已勾選了解）', () => act(async () => { setResumeGateForTest({ state: 'stale-data', resumeSeq: 1, staleAcknowledged: true }); })],
        ['回到前景同步中', () => act(async () => { setResumeGateForTest({ state: 'resyncing', resumeSeq: 1, staleAcknowledged: false }); })],
        ['連線中斷', () => { h.live = false; return publish({}); }],
        ['環境未確認', () => { h.simulation = undefined; return publish({ trades: [] }); }],
    ])('%s：顯示待確認、兩顆鍵停用', async (_name, change) => {
        await open();
        expect(all('ticket-exit-all')[0]!.props.disabled).toBe(false);
        await change();
        await act(async () => { view!.update(createElement(OrderTicketSheet)); });
        expect(at('ticket-holding')).toContain(HOLDING_TEXT.unknown);
        expect(at('ticket-holding')).not.toMatch(/\d/);
        expect([all('ticket-exit-all')[0]!.props.disabled, all('ticket-exit-half')[0]!.props.disabled]).toEqual([true, true]);
        await press('ticket-exit-all');
        expect(qty()).toBe('1');
    });

    it('遮蔽金額：持有、可賣與平倉說明都不透露數量；帶入的數量與預覽鍵照實', async () => {
        h.privMoney = true;
        h.state = { ...h.state, trades: [selling(1)] };
        await open();
        expect(at('ticket-holding')).not.toMatch(/\d/);
        await press('ticket-exit-all');
        expect(qty()).toBe('2');
        expect(at('ticket-preview')).toContain('2 張');
        expect(at('ticket-exit-note')).not.toMatch(/\d|可平/);
    });

    it.each([['不足 1 張', 500, '整股'], ['超過 999 股', 2500, '零股'], ['沒有可賣', 0, '整股']] as const)('遮蔽金額：停用原因（%s）也不透露持有大小', async (_name, shares, unit) => {
        h.privMoney = true;
        h.state = { ...h.state, positions: [cash(shares || 1000)], trades: shares ? [] : [selling(1)] };
        await open();
        if (unit === '零股') await click('零股');
        const key = all('ticket-exit-all')[0]!;
        expect(key.props.disabled).toBe(true);
        expect(at('ticket-exit-reason')).toBe(HOLDING_TEXT.masked);
        expect(key.props['aria-label']).toContain(HOLDING_TEXT.masked);
        expect(`${at('ticket-holding')}${key.props['aria-label']}`).not.toMatch(/\d|不足|超過|沒有可/);
    });

    it('期貨：可平口數；倉別選新倉就沒有鍵', async () => {
        h.contract = future;
        h.state = { ...h.state, positions: [{ account: h.accounts.F, code: 'TXFA7', direction: 'Buy', quantity: 5 }] };
        await open();
        expect(at('ticket-holding')).toContain('多單 5 口・可平 5 口');
        await press('ticket-exit-half');
        expect(qty()).toBe('2');
        await click('新倉');
        expect(all('ticket-exit-all')).toHaveLength(0);
    });
});

describe('盤中零股用金額算股數', () => {
    it('只在盤中零股出現；按了才帶入，之後改價不會自己改數量', async () => {
        await open({ action: 'Buy' });
        expect(all('ticket-odd-amount')).toHaveLength(0);
        await click('零股');
        await type('ticket-amount', '10,000');
        expect(at('ticket-amount-note')).toBe(ODD_AMOUNT_TEXT.needPrice);
        expect(all('ticket-amount-apply')[0]!.props.disabled).toBe(true);
        await type('ticket-price', '100');
        expect(at('ticket-amount-note')).toBe('約 99 股：9,900 元＋手續費約 14 元');
        expect(qty()).toBe('1');
        await press('ticket-amount-apply');
        expect(qty()).toBe('99');
        await type('ticket-price', '105');
        expect(qty()).toBe('99');
        await type('ticket-amount', '50');
        expect(at('ticket-amount-note')).toBe(ODD_AMOUNT_TEXT.tooSmall);
        expect(all('ticket-amount-apply')[0]!.props.disabled).toBe(true);
        await type('ticket-amount', '900000');
        expect(at('ticket-amount-note')).toContain('零股上限 999 股');
        expect(h.submit).not.toHaveBeenCalled();
    });

    it('只算買進：選賣出就不顯示', async () => {
        await open({ action: 'Buy', lot: 'IntradayOdd', price: 100 });
        expect(all('ticket-odd-amount')).toHaveLength(1);
        await click('賣出');
        expect(lot()).toBe('零股');
        expect(all('ticket-odd-amount')).toHaveLength(0);
    });

    it('遮蔽金額：結果遮住，帶入的股數照實', async () => {
        h.privMoney = true;
        await open({ action: 'Buy', lot: 'IntradayOdd', price: 100 });
        await type('ticket-amount', '10000');
        expect(at('ticket-amount-note')).toBe('約 ••••• 股：••••• 元＋手續費約 ••••• 元');
        await press('ticket-amount-apply');
        expect(qty()).toBe('99');
    });
});

describe('記住上次用整股還是零股', () => {
    const send = async () => { await type('ticket-price', '100'); await press('ticket-preview'); };
    it('零股送出後，下次買進直接是零股、寫明，而且不帶整股價；整股送出後恢復整股', async () => {
        await open({ action: 'Buy' });
        await click('零股');
        await send();
        expect(h.submit).toHaveBeenCalledOnce();
        await reopen({ action: 'Buy' });
        expect([lot(), at('ticket-lot-memory'), all('ticket-price')[0]!.props.value]).toEqual(['零股', ODD_LOT_MEMORY_NOTE, '']);
        await click('整股');
        expect([lot(), at('ticket-lot-memory'), all('ticket-price')[0]!.props.value]).toEqual(['整股', null, '100']);
        await press('ticket-preview');
        await reopen({ action: 'Buy' });
        expect(lot()).toBe('整股');
    });

    it('只切換沒送出、取消或未送出：不記', async () => {
        for (const error of [null, new OrderConfirmCancelled(), notStarted('x')]) {
            if (error) h.submit.mockRejectedValueOnce(error);
            await reopen({ action: 'Buy' });
            await click('零股');
            if (error) await send();
            await reopen({ action: 'Buy' });
            expect(lot()).toBe('整股');
        }
        expect(h.submit).toHaveBeenCalledTimes(2);
    });

    it('不用在了結：賣出照整股開；有空單時買進也是；賣出零股不會記住', async () => {
        rememberTicketLot({ code: '2330', security_type: 'STK' }, true);
        await open({ action: 'Sell' });
        expect(lot()).toBe('整股');
        h.state = { ...h.state, positions: [cash(1000, { direction: 'Sell', cond: 'ShortSelling' })] };
        await reopen({ action: 'Buy' });
        expect(lot()).toBe('整股');
        store.clear();
        h.state = { ...h.state, positions: [cash(500)] };
        await reopen({ action: 'Sell', lot: 'IntradayOdd' });
        await send();
        expect(h.submit).toHaveBeenCalledOnce();
        await reopen({ action: 'Buy' });
        expect(lot()).toBe('整股');
    });

    it('開啟後改成賣出：回到整股；使用者已填股數就不動（避免 50 股變成張）', async () => {
        rememberTicketLot({ code: '2330', security_type: 'STK' }, true);
        await open({ action: null });
        expect(lot()).toBe('零股');
        await click('賣出');
        expect([lot(), qty(), at('ticket-lot-memory')]).toEqual(['整股', '1', null]);
        await reopen({ action: 'Buy' });
        await type('ticket-qty', '50');
        await click('賣出');
        expect([lot(), qty()]).toEqual(['零股', '50']);
    });

    it('再下一筆整股買單：數量與單位照原本的，不換成零股', async () => {
        rememberTicketLot({ code: '2330', security_type: 'STK' }, true);
        await open({ action: 'Buy', quantity: 5 });
        expect([lot(), qty(), at('ticket-lot-memory')]).toEqual(['整股', '5', null]);
    });

    it('指定整股或帶價格（五檔、圖表）開啟：不套用', async () => {
        rememberTicketLot({ code: '2330', security_type: 'STK' }, true);
        await open({ action: 'Buy', lot: 'Common' });
        expect(lot()).toBe('整股');
        await reopen({ action: null, price: 99.5, source: 'depth' });
        expect([lot(), all('ticket-price')[0]!.props.value]).toEqual(['整股', '99.5']);
    });
});

describe('期權的保證金與到期日', () => {
    const margin = { available_margin: 123456, equity: 1, initial_margin: 1, today_balance: 1 };
    it('下單帳戶的可用保證金附時間、到期日；遮蔽金額遮住保證金；股票不顯示', async () => {
        h.contract = future;
        h.state = { ...h.state, positions: [], funds: [{ account: h.accounts.F, margin, updatedAt: Date.UTC(2026, 11, 24, 1) }] };
        await open({ action: 'Buy' });
        expect(at('ticket-margin')).toContain('$123,456');
        expect(at('ticket-margin')).toContain('12/24 09:00');
        expect(at('ticket-expiry')).toMatch(/^到期日 2099\/01\/20・剩 \d+ 天$/);
        h.privMoney = true;
        await publish({ trades: [{}].slice(1) });
        expect(at('ticket-margin')).not.toContain('123,456');
        h.contract = stock;
        await reopen({ action: 'Buy' });
        expect([at('ticket-margin'), at('ticket-expiry')]).toEqual([null, null]);
    });
});
