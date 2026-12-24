// 委託明細面板：完整欄位、成交時間軸（由舊到新、玉山彙總成交）、未提供逐筆明細的差額、玉山中繼資料（預約、可否刪）、
// 改價／減量／刪單只開既有的委託操作面板（不呼叫 lib 交易函式）、非未成交時不提供動作、委託從清單消失時保留內容。
// 以 vi.mock 隔離 src/lib，不打任何真實 API。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
    privMoney: false,
    locked: false,
    accounts: { accounts: [], selectedStock: null, selectedFutures: null } as Record<string, unknown>,
    trades: [] as unknown[],
    ordersError: null as string | null,
    meta: new Map<string, unknown>(),
}));
const m = vi.hoisted(() => ({ cancelOrder: vi.fn(), updatePrice: vi.fn(), updateQty: vi.fn(), notify: vi.fn(), assertLive: vi.fn(), release: vi.fn(), select: vi.fn() }));

vi.mock('../../lib/trading-state', () => ({
    useTradingState: () => ({ trades: h.trades, queries: { orders: { error: h.ordersError } } }),
    getTradingState: () => ({ trades: h.trades }),
    canReleaseOrder: (t: { released?: boolean }) => t.released === false,
    releaseUnconfirmedOrder: m.release,
}));
vi.mock('../../lib/trade', () => ({ notify: m.notify, assertTradingLive: m.assertLive }));
vi.mock('../../lib/shioaji', () => ({ cancelOrder: m.cancelOrder, updateOrderPrice: m.updatePrice, updateOrderQty: m.updateQty }));
vi.mock('../../lib/trade-mutations', () => ({
    cancellationSummary: () => ({ kind: 'ok', body: '' }),
    maskIdentifiers: (s: string) => s.replace(/\b[A-Z][A-Z0-9]\d{8}\b/g, '***'),
}));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => true }));
vi.mock('../../lib/contracts-cache', () => ({ useContract: () => undefined, ensureContract: () => Promise.resolve(undefined) }));
vi.mock('../../lib/esun/account-details', () => ({
    useEsunOrderMeta: (t: { order: { id: string } } | null) => (t ? h.meta.get(t.order.id) ?? null : null),
}));
vi.mock('../../lib/privacy', () => ({
    usePrivacyMode: () => false,
    usePrivacyMoney: () => h.privMoney,
    maskMoney: (t: string, priv: boolean) => (priv ? '•••••' : t),
}));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));
vi.mock('./route-badge', () => ({
    useOrderRoute: (a: { broker_id: string } | null) => (a ? { broker: a.broker_id.startsWith('884') ? '玉山' : '永豐' } : null),
    useRowRoute: (a: { broker_id: string } | null) => (a ? { broker: a.broker_id.startsWith('884') ? '玉山' : '永豐' } : null),
    routeBadgeText: (r: { broker: string } | null) => (r ? `送往 ${r.broker} 模擬` : '未選擇下單帳戶'),
}));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: (a: { broker_id: string }) => `${a.broker_id}-***56`, useAccountSwitchLocked: () => h.locked }));
vi.mock('../../lib/account-store', () => ({
    useAccounts: () => h.accounts,
    getAccountState: () => h.accounts,
    selectAccount: m.select,
}));
vi.mock('../../lib/account-tradable', () => ({ canTrade: (a: { signed?: boolean } | null) => a?.signed === true }));

import { esunAggregateDealSeq } from '../../lib/esun/order-mapping';
import { noteStockOrderConditions, resetStockOrderConditionsForTest } from '../../lib/stock-order-conditions';
import type { AccountedTrade } from '../../lib/types/order';
import type { Account } from '../../lib/types/portfolio';
import { getMobileUi, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { resetUnsettledForTest, trackUnsettled } from '../lib/unsettled';
import { lastDealTs, ORDER_DETAIL_TEXT, OrderDetailSheet, RELEASE_CONFIRM_MS, RELEASE_GUARD_MS } from './order-detail-sheet';
import { REORDER_TEXT } from './reorder-action';

const sinopac = { account_type: 'S', broker_id: '9A95', account_id: '0123456' };
const esun = { account_type: 'S', broker_id: '8840', account_id: '0099887' };

const mine = { ...sinopac, signed: true };
const other = { ...esun, signed: true };

type Over = { order?: Record<string, unknown>; status?: Record<string, unknown>; contract?: Record<string, unknown>; account?: typeof sinopac };
function trade(id: string, over: Over = {}): AccountedTrade {
    const account = over.account ?? sinopac;
    return {
        account,
        contract: { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, ...over.contract },
        order: {
            id, seqno: `S${id}`, ordno: `A${id}`, action: 'Buy', price: 1080, quantity: 5,
            price_type: 'LMT', order_type: 'ROD', order_lot: 'Common', order_cond: 'Cash', account, ...over.order,
        },
        status: {
            id, status: 'Submitted', status_code: '', order_quantity: 5, deal_quantity: 0, cancel_quantity: 0,
            modified_price: 0, msg: '', deals: [], order_ts: 1_700_000_000, ...over.status,
        },
    } as unknown as AccountedTrade;
}
const deal = (seq: string, price: number, quantity: number, ts: number) => ({ seq, price, quantity, ts });

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer | undefined;
const onClose = vi.fn();
const byTestId = (id: string) => view!.root.findAll(n => n.props?.['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => text(byTestId(id)[0]!);

async function render(tradeId: string | null) {
    const el = createElement(OrderDetailSheet, { tradeId, onClose });
    if (view) await act(async () => { view!.update(el); });
    else await act(async () => { view = create(el); });
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    h.privMoney = false;
    h.trades = [];
    h.ordersError = null;
    vi.stubGlobal('localStorage', undefined);
    resetStockOrderConditionsForTest();
    h.meta.clear();
    h.locked = false;
    h.accounts = { accounts: [mine, other], selectedStock: mine, selectedFutures: null };
    m.select.mockImplementation((a: unknown) => { h.accounts = { ...h.accounts, selectedStock: a }; });
    resetUnsettledForTest();
    resetMobileUiForTest();
    setResumeGateForTest(null);
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('OrderDetailSheet', () => {
    it('renders nothing when closed', async () => {
        h.trades = [trade('o1')];
        await render(null);
        expect(byTestId('order-detail-sheet')).toHaveLength(0);
    });

    it('shows full fields and a deal timeline ordered oldest first', async () => {
        h.trades = [trade('o1', {
            order: { quantity: 10 },
            status: {
                status: 'PartFilled', deal_quantity: 3, cancel_quantity: 2, modified_price: 1075, msg: '委託成功 A123456789',
                deals: [deal('d2', 1075, 2, 1_700_000_300), deal('d1', 1080, 1, 1_700_000_100)],
            },
        })];
        await render('o1');
        expect(one('detail-price')).toBe('1,075（原 1,080）');
        expect(one('detail-original')).toBe('10 張');
        expect(one('detail-filled')).toBe('3 張');
        expect(one('detail-cancelled')).toBe('2 張');
        expect(one('detail-remaining')).toBe('5 張');
        expect(one('detail-avg')).toBe('1,076.67');
        expect(one('detail-account')).toBe('送往 永豐 模擬 · 9A95-***56');
        expect(one('detail-ordno')).toBe('Ao1');
        expect(one('detail-seqno')).toBe('So1');
        expect(one('detail-msg')).toBe('委託成功 ***');
        expect(one('detail-order-time')).toMatch(/\d\d:\d\d:\d\d$/);
        expect(one('detail-last-deal')).toMatch(/\d\d:\d\d:\d\d$/);
        const deals = byTestId('detail-deal').map(text);
        expect(deals).toHaveLength(2);
        expect(deals[0]).toContain('成交 1,080 × 1 張');
        expect(deals[1]).toContain('成交 1,075 × 2 張');
        expect(byTestId('detail-no-deals')).toHaveLength(0);
        expect(byTestId('detail-esun')).toHaveLength(0);
    });

    it('遮蔽金額：所有數量、訊息裡的數量與進度條的名稱都不外露，價格照常', async () => {
        h.privMoney = true;
        h.trades = [trade('o1', {
            order: { quantity: 97 },
            status: { status: 'PartFilled', deal_quantity: 43, cancel_quantity: 21, msg: '已成交 43 張', deals: [deal('d1', 1080, 31, 1_700_000_100)] },
        })];
        await render('o1');
        for (const id of ['detail-original', 'detail-filled', 'detail-cancelled', 'detail-remaining']) expect(one(id)).toBe('••••• 張');
        expect(one('detail-price')).toBe('1,080');
        expect(one('detail-msg')).toBe('已成交 ••••• 張');
        expect(one('detail-missing')).toBe('另有 ••••• 張 成交，券商未提供逐筆明細');
        expect(byTestId('detail-deal').map(text)[0]).toContain('成交 1,080 × ••••• 張');
        const sheet = byTestId('order-detail-sheet')[0]!;
        expect(text(sheet)).not.toMatch(/(97|43|21|31|33|12) ?(張|／)/);
        const labels = sheet.findAll(n => typeof n.props?.['aria-label'] === 'string').map(n => n.props['aria-label'] as string);
        expect(labels).toContain('成交進度');
        expect(labels.join('｜')).not.toMatch(/97|43|76/);
    });

    it('marks E.SUN aggregate deals, shows missing per-deal quantity and E.SUN metadata', async () => {
        h.meta.set('e1', { reservation: true, pendingReservation: false, workDate: '2026-11-06', orderDate: '2026-11-05', orderTime: '20:15:00', cancellable: false });
        h.trades = [trade('e1', {
            account: esun,
            order: { quantity: 6 },
            status: { status: 'PartFilled', deal_quantity: 4, deals: [deal(esunAggregateDealSeq('e1'), 1080, 2, 1_700_000_000), deal('m1', 1085, 1, 1_700_000_500)] },
        })];
        await render('e1');
        const deals = byTestId('detail-deal').map(text);
        expect(deals).toHaveLength(2);
        expect(deals.some(d => d.includes('彙總'))).toBe(true);
        expect(one('detail-missing')).toBe('另有 1 張 成交，券商未提供逐筆明細');
        expect(one('detail-esun-reservation')).toBe('預約 11/06');
        expect(one('detail-esun-cancellable')).toContain('券商標示不可刪');
        // 刪單一律提供（不因 celable 隱藏）
        expect(byTestId('detail-cancel-button')).toHaveLength(1);
    });

    it('shows 尚無成交 without deals', async () => {
        h.trades = [trade('o1')];
        await render('o1');
        expect(one('detail-no-deals')).toBe(ORDER_DETAIL_TEXT.noDeals);
        expect(one('detail-last-deal')).toBe('—');
    });

    it('actions only close the sheet and open the existing order action sheet', async () => {
        h.trades = [trade('o1')];
        await render('o1');
        expect(byTestId('detail-price-button')).toHaveLength(1);
        expect(byTestId('detail-qty-button')).toHaveLength(1);
        await act(async () => { byTestId('detail-cancel-button')[0]!.props.onClick(); });
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(getMobileUi().orderAction).toMatchObject({ tradeId: 'o1', kind: 'cancel' });
        expect(m.cancelOrder).not.toHaveBeenCalled();
        expect(m.updatePrice).not.toHaveBeenCalled();
        expect(m.updateQty).not.toHaveBeenCalled();
    });

    it('follows the action rules: odd lots have no 改價; non-working orders have no actions', async () => {
        h.trades = [
            trade('o2', { order: { order_lot: 'IntradayOdd', quantity: 300 }, status: { order_quantity: 300 } }),
            trade('o3', { status: { status: 'Filled', deal_quantity: 5, deals: [deal('d1', 1080, 5, 1_700_000_100)] } }),
        ];
        await render('o2');
        expect(byTestId('detail-price-button')).toHaveLength(0);
        expect(byTestId('detail-qty-button')).toHaveLength(1);
        await render('o3');
        expect(byTestId('detail-cancel-button')).toHaveLength(0);
        expect(one('detail-gone')).toBe(ORDER_DETAIL_TEXT.gone);
    });

    it('keeps the last seen content when the order leaves the list, without actions', async () => {
        h.trades = [trade('o1')];
        await render('o1');
        h.trades = [];
        await render('o1');
        expect(one('detail-ordno')).toBe('Ao1');
        expect(byTestId('detail-cancel-button')).toHaveLength(0);
    });

    it('shows not found for an unknown order', async () => {
        await render('zz');
        expect(text(byTestId('order-detail-sheet')[0]!)).toContain(ORDER_DETAIL_TEXT.notFound);
    });

    // X3 F2:F1：玉山重新讀取後的逐筆成交只有委託時間
    it('E.SUN per-fill deals carrying only the order time are not shown as fill times', async () => {
        h.trades = [trade('e2', {
            account: esun,
            order: { quantity: 2 },
            status: { status: 'Filled', order_quantity: 2, deal_quantity: 2, deals: [deal('000417', 1080, 1, 1_700_000_000), deal('000418', 1085, 1, 1_700_000_000)] },
        })];
        await render('e2');
        expect(one('detail-last-deal')).toBe('券商未提供成交時間');
        const deals = byTestId('detail-deal').map(text);
        expect(deals).toEqual(['—成交 1,080 × 1 張（券商未提供成交時間）', '—成交 1,085 × 1 張（券商未提供成交時間）']);
    });

    it('E.SUN: a live (SSE) deal keeps its fill time, sorts first and is the 最後成交; untimed deals follow with a note', async () => {
        h.trades = [trade('e3', {
            account: esun,
            order: { quantity: 2 },
            status: { status: 'Filled', order_quantity: 2, deal_quantity: 2, deals: [deal('000417', 1080, 1, 1_700_000_000), deal('000418', 1085, 1, 1_700_000_900)] },
        })];
        await render('e3');
        const deals = byTestId('detail-deal').map(text);
        expect(deals[0]).toMatch(/^(\d\d\/\d\d )?\d\d:\d\d:\d\d成交 1,085 × 1 張$/);
        expect(deals[1]).toBe('—成交 1,080 × 1 張（券商未提供成交時間）');
        expect(one('detail-last-deal')).toBe(deals[0]!.replace('成交 1,085 × 1 張', ''));
        expect(byTestId('detail-timeline-note')).toHaveLength(1);
        expect(lastDealTs(h.trades[0] as AccountedTrade)).toBe(1_700_000_900);
    });

    it('lastDealTs returns the latest deal time', () => {
        expect(lastDealTs(trade('o1', { status: { deals: [deal('a', 1, 1, 5), deal('b', 1, 1, 9), deal('c', 1, 1, 7)] } }))).toBe(9);
        expect(lastDealTs(trade('o1'))).toBe(0);
    });
});

describe('OrderDetailSheet — 狀態文字', () => {
    it('預約單已有書號顯示「已委託」，沒有書號顯示「預約中」', async () => {
        h.trades = [trade('o1', { status: { status: 'PreSubmitted' } }), trade('o2', { order: { ordno: '' }, status: { status: 'PreSubmitted' } })];
        await render('o1');
        expect(one('order-detail-body')).toContain('已委託');
        expect(one('order-detail-body')).not.toContain('預約中');
        await render('o2');
        expect(one('order-detail-body')).toContain('預約中');
    });
});

describe('OrderDetailSheet — 遮蔽金額時的狀態文字', () => {
    it('部分成交後取消：不寫出數量', async () => {
        h.trades = [trade('o1', { order: { quantity: 97 }, status: { status: 'Filled', deal_quantity: 43 } })];
        await render('o1');
        expect(one('order-detail-body')).toContain('成交 43／97，其餘已取消');
        h.privMoney = true;
        await render('o1');
        expect(one('order-detail-body')).toContain('部分成交，其餘已取消');
        expect(one('order-detail-body')).not.toMatch(/43|97/);
    });
});

describe('OrderDetailSheet — 結果未確認的委託', () => {
    // released === false＝完成一次更新後仍未確認（規則在 lib 的 canReleaseOrder，另有測試）
    const unconfirmed = (action: string, over: { released?: boolean } = { released: false }) => ({
        ...trade('o1', { order: { action, ordno: '00000' }, status: { status: 'PendingSubmit', status_code: '0', msg: '處理中' } }), ...over,
    });
    const release = () => byTestId('detail-release-button')[0]!;
    const press = () => act(async () => { release().props.onClick(); });
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('賣單：按兩次才釋放，連點不算；不呼叫任何送單函式', async () => {
        h.trades = [unconfirmed('Sell')];
        await render('o1');
        expect(one('detail-release-note')).toBe(ORDER_DETAIL_TEXT.release);
        expect(one('detail-release-button')).toBe('我已核對，釋放股數');
        await press();
        expect(one('detail-release-button')).toBe('再按一次釋放');
        await press();
        await wait(RELEASE_GUARD_MS - 1);
        await press();
        expect(m.release).not.toHaveBeenCalled();
        await wait(1);
        await press();
        expect(m.release).toHaveBeenCalledExactlyOnceWith(h.trades[0]);
        expect([m.cancelOrder, m.updatePrice, m.updateQty].every(f => f.mock.calls.length === 0)).toBe(true);
    });

    it('遮蔽金額：可以釋放時數量照實顯示（要拿去跟券商核對）；釋放後恢復遮蔽', async () => {
        h.privMoney = true;
        const base = unconfirmed('Sell');
        const order = { ...base, order: { ...base.order, quantity: 97 }, status: { ...base.status, order_ts: Date.now() / 1000, msg: '委託 97 張處理中' } };
        h.trades = [order];
        await render('o1');
        expect(byTestId('detail-release-button')).toHaveLength(1);
        expect(one('detail-original')).toBe('97 張');
        expect(one('detail-remaining')).toBe('97 張');
        expect(one('detail-msg')).toBe('委託 97 張處理中');
        expect(text(byTestId('order-detail-sheet')[0]!)).not.toContain('•••••');
        h.trades = [{ ...order, released: true }];
        await render('o1');
        expect(byTestId('detail-release-button')).toHaveLength(0);
        expect(one('detail-original')).toBe('••••• 張');
    });

    it('買單用「不再計入」；4 秒沒有再按就還原，之後要重新按兩次', async () => {
        h.trades = [unconfirmed('Buy')];
        await render('o1');
        expect(one('detail-release-button')).toBe('我已核對，不再計入');
        await press();
        expect(one('detail-release-button')).toBe('再按一次確認');
        await wait(RELEASE_CONFIRM_MS);
        expect(one('detail-release-button')).toBe('我已核對，不再計入');
        await press();
        expect(m.release).not.toHaveBeenCalled();
    });

    it('換到另一筆委託：不沿用前一筆的待確認狀態', async () => {
        h.trades = [unconfirmed('Sell'), { ...unconfirmed('Sell'), ...trade('o2', { order: { action: 'Sell' } }) }];
        await render('o1');
        await press();
        await wait(RELEASE_GUARD_MS);
        await render('o2');
        expect(one('detail-release-button')).toBe('我已核對，釋放股數');
        await press();
        expect(m.release).not.toHaveBeenCalled();
    });

    it('不可釋放（一般委託、還沒更新過、已釋放、已從清單消失）時不出現', async () => {
        for (const t of [trade('o1'), unconfirmed('Sell', {}), unconfirmed('Sell', { released: true })]) {
            h.trades = [t];
            await render('o1');
            expect(byTestId('order-detail-body')).toHaveLength(1);
            expect(byTestId('detail-release-button')).toHaveLength(0);
            expect(byTestId('detail-release-note')).toHaveLength(0);
        }
        h.trades = [unconfirmed('Sell')];
        await render('o1');
        expect(byTestId('detail-release-button')).toHaveLength(1);
        h.trades = [];
        await render('o1');
        expect(byTestId('order-detail-body')).toHaveLength(1);
        expect(byTestId('detail-release-button')).toHaveLength(0);
    });
});

describe('OrderDetailSheet — 再下一筆', () => {
    const press = (id: string) => act(async () => { byTestId(id)[0]!.props.onClick(); });
    const cancelled = (over: Over = {}) => trade('o1', { ...over, status: { status: 'Cancelled', cancel_quantity: 5, ...over.status } });

    it('同一個帳戶：關閉明細、開一般的下單面板；不帶之前的價、不送任何委託', async () => {
        h.trades = [cancelled()];
        await render('o1');
        await press('detail-reorder-button');
        expect(onClose).toHaveBeenCalledOnce();
        const ticket = getMobileUi().ticket!;
        expect(ticket).toMatchObject({ code: '2330', action: 'Buy', price: null, quantity: 5, priceType: 'LMT', orderType: 'ROD', previous: { price: '委託價 1,080' } });
        expect(getMobileUi().orderAction).toBeNull();
        for (const f of [m.cancelOrder, m.updatePrice, m.updateQty, m.select]) expect(f).not.toHaveBeenCalled();
    });

    it('未成交的委託也有，和改價、減量、刪單分開一列', async () => {
        h.trades = [trade('o1')];
        await render('o1');
        expect(byTestId('detail-cancel-button')).toHaveLength(1);
        expect(byTestId('detail-reorder-button')).toHaveLength(1);
    });

    it('帳戶不同：先說明，切換成功才開', async () => {
        h.accounts = { ...h.accounts, selectedStock: other };
        h.trades = [cancelled()];
        await render('o1');
        await press('detail-reorder-button');
        expect(getMobileUi().ticket).toBeNull();
        expect(one('detail-reorder-account')).toContain('這筆是用 永豐 9A95-***56 下的，目前選取的是 玉山 8840-***56');
        await press('detail-reorder-switch');
        expect(m.select).toHaveBeenCalledWith(mine);
        expect(getMobileUi().ticket).toMatchObject({ code: '2330' });
    });

    it('帳戶沒有切換成功：不開面板', async () => {
        h.accounts = { ...h.accounts, selectedStock: other };
        m.select.mockImplementation(() => undefined);
        h.trades = [cancelled()];
        await render('o1');
        await press('detail-reorder-button');
        await press('detail-reorder-switch');
        expect(getMobileUi().ticket).toBeNull();
        expect(text(view!.root)).toContain(REORDER_TEXT.switchFailed);
    });

    it('原本的帳戶不能用：說明後才能改用目前的帳戶；目前的也不能用就不給', async () => {
        h.accounts = { accounts: [{ ...mine, signed: false }, other], selectedStock: other, selectedFutures: null };
        h.trades = [cancelled()];
        await render('o1');
        await press('detail-reorder-button');
        expect(one('detail-reorder-account')).toContain('原本的帳戶 永豐 9A95-***56 現在不能下單。可以改用目前選取的 玉山 8840-***56');
        expect(byTestId('detail-reorder-switch')).toHaveLength(0);
        await press('detail-reorder-current');
        expect(m.select).not.toHaveBeenCalled();
        expect(getMobileUi().ticket).toMatchObject({ previous: { account: sinopac } });

        resetMobileUiForTest();
        h.accounts = { accounts: [], selectedStock: null, selectedFutures: null };
        await act(async () => view!.unmount());
        view = undefined;
        await render('o1');
        await press('detail-reorder-button');
        expect(one('detail-reorder-account')).toContain(REORDER_TEXT.noAccount);
        expect(byTestId('detail-reorder-current')).toHaveLength(0);
    });

    it('下單面板或確認進行中不能切換帳戶', async () => {
        h.accounts = { ...h.accounts, selectedStock: other };
        h.locked = true;
        h.trades = [cancelled()];
        await render('o1');
        await press('detail-reorder-button');
        expect(byTestId('detail-reorder-switch')[0]!.props.disabled).toBe(true);
    });

    it('結果未確認的委託沒有「再下一筆」；委託已從清單消失也沒有', async () => {
        h.trades = [trade('o1', { status: { status: 'Inactive' } })];
        await render('o1');
        expect(byTestId('detail-reorder-button')).toHaveLength(0);
        h.trades = [cancelled()];
        await render('o1');
        expect(byTestId('detail-reorder-button')).toHaveLength(1);
        h.trades = [];
        await render('o1');
        expect(byTestId('order-detail-body')).toHaveLength(1);
        expect(byTestId('detail-reorder-button')).toHaveLength(0);
    });

    it('現股賣出不知道是不是當沖先賣：不提供；送單時記下的條件到了才有，並照原本的帶入', async () => {
        h.trades = [cancelled({ order: { action: 'Sell' } })];
        await render('o1');
        expect(byTestId('detail-reorder-button')).toHaveLength(0);
        await act(async () => noteStockOrderConditions(mine as unknown as Account, { id: 'o1', seqno: 'So1', ordno: 'Ao1' }, { daytrade_short: true }));
        await press('detail-reorder-button');
        expect(getMobileUi().ticket).toMatchObject({ action: 'Sell', daytradeShort: true });
    });

    it('待對帳點名這一筆玉山委託：停用並說明；點名別筆的不影響', async () => {
        h.trades = [cancelled({ account: esun, order: { order_cond: 'MarginTrading' } })];
        h.ordersError = '玉山委託 o12 收到失敗回報，無法判定被拒的是新單、刪單或改單';
        await render('o1');
        expect(byTestId('detail-reorder-button')[0]!.props.disabled).toBeFalsy();
        h.ordersError += '；玉山委託 o1 收到失敗回報（88），無法判定被拒的是新單、刪單或改單';
        await render('o1');
        expect(byTestId('detail-reorder-button')[0]!.props.disabled).toBe(true);
        expect(one('detail-reorder-reason')).toBe(REORDER_TEXT.unsettled);
    });

    it('有任何委託的結果還沒確認，或這一筆正在改單、刪單：停用並說明', async () => {
        h.trades = [cancelled()];
        await render('o1');
        for (const [kind, id] of [['outcome', ''], ['amend', 'o1'], ['cancel', 'o1'], ['qtyConfirm', 'o1']] as const) {
            let release!: () => void;
            await act(async () => { release = trackUnsettled(kind, id); });
            expect(byTestId('detail-reorder-button')[0]!.props.disabled, kind).toBe(true);
            expect(one('detail-reorder-reason')).toBe(REORDER_TEXT.unsettled);
            await act(async () => { release(); });
            expect(byTestId('detail-reorder-button')[0]!.props.disabled, kind).toBeFalsy();
        }
    });
});
