// 改價／減量還沒回覆時在手機面板滑動刪單：走真正的 src/lib（cancelOrder → observeTradeMutation → Web Locks 等待），
// 只替換 HTTP、玉山 service 掛鉤與交易狀態。驗證每一條分支送出的請求：最多一筆刪單、期間已結束或等太久就不送。
import '../../test/server-mode-confirmed';
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountedTrade, Trade } from '../../lib/types/order';
import type { Account } from '../../lib/types/portfolio';

const m = vi.hoisted(() => ({
    accounts: [] as unknown[],
    trades: [] as unknown[],
    base: '',
    notify: vi.fn(),
    /** 依序送出的改刪單請求（永豐為 API 路徑、玉山為 esun:*） */
    sent: [] as string[],
    /** 送出刪單當下 lib 用的委託（玉山） */
    cancelledTrade: null as unknown,
    /** 改價送出前的價格檢查（還沒拿委託互斥鎖） */
    reprice: async (): Promise<string | null> => null,
    answer: null as null | { resolve(t: unknown): void; reject(e: Error): void },
}));
const UPDATE_PRICE = '/api/v1/order/update_price';
const UPDATE_QTY = '/api/v1/order/update_qty';
const CANCEL = '/api/v1/order/cancel_order';

const pending = (name: string) => {
    m.sent.push(name);
    return new Promise((resolve, reject) => { m.answer = { resolve, reject }; });
};
vi.mock('../../lib/api', async original => ({
    ...await original<object>(),
    apiGet: vi.fn(),
    apiPost: (path: string, _body: unknown, opts?: { beforeDispatch?: () => void }) => {
        if (path === UPDATE_PRICE || path === UPDATE_QTY) {
            opts?.beforeDispatch?.();
            return pending(path);
        }
        if (path === CANCEL) {
            try { opts?.beforeDispatch?.(); } catch (e) { return Promise.reject(e); }
            m.sent.push(path);
            return Promise.resolve(m.trades[0]);
        }
        if (path === '/api/v1/order/trades') return Promise.resolve([row(account(), CANCELLED)]);
        return Promise.resolve({});
    },
}));
vi.mock('../../lib/runtime', async original => ({ ...await original<object>(), getApiBase: () => m.base }));
vi.mock('../../lib/account-store', () => ({
    useAccounts: () => ({ accounts: m.accounts, selectedStock: null, selectedFutures: null }),
    getAccountState: () => ({ accounts: m.accounts }),
    accountFor: () => m.accounts[0],
}));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => ({ trades: m.trades, loading: false, queries: { orders: { updatedAt: 1 } } }),
    subscribeTradingState: () => () => undefined,
    useTradingState: () => ({ trades: m.trades }),
    hasOrdersBaseline: () => true,
    cancelCacheTrusted: () => true,
    locallyCancelled: () => false,
}));
// 改單送出後的結果確認見 order-amend-result.test.tsx；這裡一律不再發通知
vi.mock('../../lib/change-confirm', () => ({ changeResult: () => Promise.resolve('refused') }));
vi.mock('../../lib/reprice-check', () => ({ repriceProblem: () => m.reprice() }));
vi.mock('../../lib/trade', () => ({ notify: m.notify, assertTradingLive: () => undefined }));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => true }));
// 現價不開真的行情連線（規則見 hooks/use-live-prices.test.ts）
vi.mock('../hooks/use-live-prices', () => ({ useLivePrices: () => ({ last: null, bid1: null, ask1: null }) }));
vi.mock('../../lib/contracts-cache', () => ({
    useContract: () => undefined, getCachedContract: () => undefined, ensureContract: () => Promise.resolve(undefined),
}));
vi.mock('../../lib/esun/account-details', async original => ({ ...await original<object>(), useEsunOrderMeta: () => null }));
vi.mock('../../lib/esun/dispatch', async original => ({
    ...await original<object>(),
    updateEsunOrderPrice: () => pending('esun:price'),
    updateEsunOrderQty: () => pending('esun:qty'),
    cancelEsunOrder: async (before: Trade, acc: Account, opts: { beforeSend?: () => void }) => {
        opts.beforeSend?.();
        m.sent.push('esun:cancel');
        m.cancelledTrade = before;
        return { ...before, account: acc, status: { ...before.status, ...CANCELLED } };
    },
}));
vi.mock('../../lib/privacy', () => ({ usePrivacyMode: () => false, secretMoney: (t: string) => t }));
vi.mock('./route-badge', () => ({ useRowRoute: () => null, useOrderRoute: () => null, routeBadgeText: () => '' }));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: () => 'acct' }));

import { beginServerInfoRequest, observeServerInfo } from '../../lib/server-info-store';
import { SHARED_ORDER_REASON } from '../../lib/shared-order';
import { CANCEL_WAIT_MS } from '../../lib/trade-mutations';
import { closeOrderAction, getMobileUi, openOrderAction, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { resetTradingActivityForTest, setEnvSwitch } from '../lib/trading-activity';
import { ORDER_ACTION_TEXT, OrderActionSheet } from './order-action-sheet';
import { SlideToConfirm } from './slide-to-confirm';

const sinopac = { account_type: 'S', broker_id: '9A95', account_id: '0123456', signed: true, username: '', person_id: '' };
const esun = { account_type: 'S', broker_id: '8840', account_id: '0099887', signed: true, username: '', person_id: '' };
const CANCELLED = { status: 'Cancelled', cancel_quantity: 5 };
const account = () => m.accounts[0] as typeof sinopac;
function row(acc: typeof sinopac, status: Record<string, unknown> = {}, order: Record<string, unknown> = {}): AccountedTrade {
    return {
        account: acc,
        contract: { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null },
        order: { id: 'o1', seqno: 'S1', ordno: 'A1', action: 'Buy', price: 1080, quantity: 5, price_type: 'LMT', order_type: 'ROD', order_lot: 'Common', account: acc, ...order },
        status: { id: 'o1', status: 'Submitted', order_quantity: 5, deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [], ...status },
    } as unknown as AccountedTrade;
}

/** Web Locks：ifAvailable、排隊與 signal 照規格 */
function fakeLocks() {
    const held = new Set<string>();
    const queues = new Map<string, (() => void)[]>();
    const run = async (name: string, cb: (l: object | null) => unknown) => {
        held.add(name);
        try { return await cb({ name }); } finally {
            held.delete(name);
            queues.get(name)?.shift()?.();
        }
    };
    return { request: (name: string, o: { ifAvailable?: boolean; signal?: AbortSignal }, cb: (l: object | null) => unknown) => {
        const busy = held.has(name) || !!queues.get(name)?.length;
        if (!busy) return run(name, cb);
        if (o.ifAvailable) return Promise.resolve().then(() => cb(null));
        return new Promise((resolve, reject) => {
            const queue = queues.get(name) ?? [];
            queues.set(name, queue);
            const go = () => { resolve(run(name, cb)); };
            queue.push(go);
            o.signal?.addEventListener('abort', () => {
                const i = queue.indexOf(go);
                if (i >= 0) { queue.splice(i, 1); reject(o.signal!.reason as Error); }
            });
        });
    } };
}

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer;
const byTestId = (id: string) => view.root.findAll(n => n.props?.['data-testid'] === id && typeof n.type === 'string');
const slide = () => view.root.findAll(n => n.type === SlideToConfirm)[0]!;
const tick = (ms = 20) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const confirm = () => act(async () => { slide().props.onConfirm(); await vi.advanceTimersByTimeAsync(20); });
const notices = () => m.notify.mock.calls.map(c => c[0] as { title: string; body: string });

type Kind = 'price' | 'qty';
/** 滑動送出改價／減量（不回覆）→ 改為刪單 → 滑動刪單；回傳送出的改單請求 */
async function amendThenCancel(kind: Kind) {
    await act(async () => { openOrderAction('o1', kind); });
    if (kind === 'price') {
        await act(async () => { byTestId('order-action-price')[0]!.props.onChange({ target: { value: '1085' } }); });
    }
    await confirm();
    const amend = [...m.sent];
    expect(notices()).toEqual([]);
    expect(amend).toHaveLength(1);
    await act(async () => { byTestId('order-action-to-cancel')[0]!.props.onClick(); });
    expect(m.sent).toEqual(amend);
    await confirm();
    expect(m.sent).toEqual(amend); // 有結果前不送
    expect(byTestId('order-action-cancel-waiting')).toHaveLength(1);
    expect(slide().props).toMatchObject({ disabled: true, disabledReason: ORDER_ACTION_TEXT.cancelWaiting });
    return amend[0]!;
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('navigator', { locks: fakeLocks() });
    vi.clearAllMocks();
    m.base = `fixture-${Math.random()}`;
    m.sent = [];
    m.cancelledTrade = null;
    m.reprice = async () => null;
    resetMobileUiForTest();
    resetTradingActivityForTest();
    setResumeGateForTest(null);
});
afterEach(async () => {
    m.answer?.resolve(m.trades[0]);
    await tick(5_000);
    await act(async () => { view.unmount(); });
    m.answer = null;
    resetTradingActivityForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe.each([
    ['永豐', sinopac, { price: UPDATE_PRICE, qty: UPDATE_QTY, cancel: CANCEL }],
    ['玉山', esun, { price: 'esun:price', qty: 'esun:qty', cancel: 'esun:cancel' }],
])('%s：改單還沒回覆時刪單', (_broker, acc, path) => {
    beforeEach(async () => {
        m.accounts = [acc];
        m.trades = [row(acc)];
        await act(async () => { view = create(createElement(OrderActionSheet)); });
    });

    it.each<Kind>(['price', 'qty'])('%s 成功後送出一次刪單，結果確認後關閉面板', async (kind) => {
        expect(await amendThenCancel(kind)).toBe(path[kind]);
        // 改單有結果時委託已更新：刪單以最新內容送出
        m.trades = [row(acc, kind === 'price' ? { modified_price: 1085 } : { cancel_quantity: 1 })];
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick(3_000);
        expect(m.sent).toEqual([path[kind], path.cancel]);
        if (acc === esun) expect(m.cancelledTrade).toBe(m.trades[0]);
        expect(notices().map(n => n.title)).toEqual([kind === 'price' ? '改價已送出' : '減量已送出', '刪單結果']);
        expect(notices()[1]!.body).toContain('已確認取消 1 筆');
        expect(getMobileUi().orderAction).toBeNull();
    });

    it('改單結果不明：刪單照送一次', async () => {
        await amendThenCancel('price');
        await act(async () => { m.answer!.reject(new Error('timeout')); });
        await tick(3_000);
        expect(m.sent).toEqual([path.price, path.cancel]);
        expect(notices().map(n => n.title)).toEqual(['改價失敗或結果未知', '刪單結果']);
    });

    it.each([
        ['全部成交', { status: 'Filled', deal_quantity: 5 }],
        ['已取消', CANCELLED],
    ])('等待期間%s：不送刪單並說明，不留在等待狀態', async (_n, status) => {
        await amendThenCancel('qty');
        m.trades = [row(acc, status)];
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick();
        expect(m.sent).toEqual([path.qty]);
        expect(notices().at(-1)).toMatchObject({ title: '刪單未送出', body: expect.stringContaining('已全部成交或已取消') });
        expect(byTestId('order-action-cancel-waiting')).toHaveLength(0);
        expect(text(byTestId('order-action-feedback')[0]!)).toContain('沒有送出');
        expect(byTestId('order-action-gone')).toHaveLength(1);
        expect(slide().props).toMatchObject({ disabled: true, disabledReason: ORDER_ACTION_TEXT.gone });
        await tick(3_000);
        expect(m.sent).toEqual([path.qty]);
    });

    it('等太久：說明沒有送出並解除等待；晚到的結果不會觸發刪單；之後可再滑一次', async () => {
        await amendThenCancel('price');
        await tick(CANCEL_WAIT_MS);
        expect(notices().at(-1)).toMatchObject({ title: '刪單未送出', body: expect.stringContaining('刪單沒有送出') });
        expect(byTestId('order-action-cancel-waiting')).toHaveLength(0);
        expect(slide().props.disabled).toBe(false);
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick(3_000);
        expect(m.sent).toEqual([path.price]);
        await confirm();
        await tick(3_000);
        expect(m.sent).toEqual([path.price, path.cancel]);
    });

    it('等待中重複滑動、關掉面板再開一次：都不會有第二筆刪單', async () => {
        await amendThenCancel('price');
        await confirm();
        await act(async () => { closeOrderAction(); });
        await act(async () => { openOrderAction('o1', 'cancel'); });
        expect(slide().props.disabled).toBe(true);
        expect(text(byTestId('order-action-unsettled')[0]!)).toBe(ORDER_ACTION_TEXT.unsettled);
        await confirm();
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick(3_000);
        expect(m.sent).toEqual([path.price, path.cancel]);
        expect(slide().props.disabled).toBe(false); // 第一筆結束後不殘留停用
    });

    it('等待期間模擬／正式模式改變：不送刪單', async () => {
        observeServerInfo(beginServerInfoRequest(), { simulation: true } as never);
        await amendThenCancel('price');
        observeServerInfo(beginServerInfoRequest(), { simulation: false } as never);
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick(3_000);
        expect(m.sent).toEqual([path.price]);
        expect(notices().at(-1)).toMatchObject({ title: '刪單未送出' });
    });

    it('等待期間玉山開始切換環境：玉山不送，永豐照常', async () => {
        await amendThenCancel('price');
        await act(async () => { setEnvSwitch({ target: 'PRODUCTION', phase: 'switching' }); });
        await act(async () => { m.answer!.resolve(m.trades[0]); });
        await tick(3_000);
        expect(m.sent).toEqual(acc === esun ? [path.price] : [path.price, path.cancel]);
        expect(byTestId('order-action-cancel-waiting')).toHaveLength(0);
    });

    it('改價還在檢查價格（尚未送出）：刪單直接送出一次，改價之後不送', async () => {
        let checked!: (v: null) => void;
        m.reprice = () => new Promise(resolve => { checked = resolve; });
        await act(async () => { openOrderAction('o1', 'price'); });
        await act(async () => { byTestId('order-action-price')[0]!.props.onChange({ target: { value: '1085' } }); });
        await confirm();
        expect(m.sent).toEqual([]);
        await act(async () => { byTestId('order-action-to-cancel')[0]!.props.onClick(); });
        await confirm();
        await tick(3_000);
        expect(m.sent).toEqual([path.cancel]);
        await act(async () => { checked(null); });
        await tick();
        expect(m.sent).toEqual([path.cancel]);
        expect(notices().map(n => n.title)).toEqual(['刪單結果', '改價未送出']);
    });

    it('沒有進行中的改單：直接送出，不顯示等待', async () => {
        await act(async () => { openOrderAction('o1', 'cancel'); });
        expect(byTestId('order-action-amend-pending')).toHaveLength(0);
        await confirm();
        await tick(3_000);
        expect(m.sent).toEqual([path.cancel]);
    });
});

it('其他通路的委託（共用 id）：沒有刪單滑塊', async () => {
    const futures = { ...sinopac, account_type: 'F' };
    m.accounts = [futures];
    m.trades = [{ ...row(futures, {}, { seqno: '000000', ordno: 'Z1' }), contract: { code: 'TXFA7', security_type: 'FUT', exchange: 'TAIFEX', target_code: null } }];
    const { orderRowId, isSharedOrder } = await import('../../lib/shared-order');
    const t = m.trades[0] as Trade;
    expect(isSharedOrder(t)).toBe(true);
    await act(async () => { view = create(createElement(OrderActionSheet)); });
    await act(async () => { openOrderAction(orderRowId(t), 'cancel'); });
    expect(view.root.findAll(n => n.type === SlideToConfirm)).toHaveLength(0);
    expect(text(byTestId('order-action-locked')[0]!)).toBe(SHARED_ORDER_REASON);
});
