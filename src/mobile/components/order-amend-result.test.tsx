// 改價／減量送出後的結果通知：走真正的 lib/change-confirm.ts 與 lib/order-op-report.ts，只替換交易狀態、回報來源與送出函式。
// 已生效、被拒（不重複通知）、未確認（琥珀色）、期間全部成交或刪單（不說成已生效）、面板關閉後仍通知、確認過程出錯；玉山與永豐都跑。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountedTrade } from '../../lib/types/order';

const m = vi.hoisted(() => ({
    trades: [] as unknown[],
    notify: vi.fn(),
    updatePrice: vi.fn(),
    updateQty: vi.fn(),
    cancelOrder: vi.fn(),
    reconcile: vi.fn(async (): Promise<void> => undefined),
    listeners: new Set<() => void>(),
    report: null as ((r: unknown) => void) | null,
}));
vi.mock('../../lib/trading-state', () => ({
    useTradingState: () => ({ trades: m.trades }),
    getTradingState: () => ({ trades: m.trades, loading: false, queries: { orders: { updatedAt: 1 } } }),
    reconcileOrdersOnce: m.reconcile,
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
vi.mock('../../lib/stream', async original => ({
    ...await original<object>(),
    onOrderEvent: (l: (r: unknown) => void) => { m.report = l; return () => undefined; },
}));
vi.mock('../../lib/trade', () => ({ notify: m.notify, assertTradingLive: () => undefined }));
vi.mock('../../lib/shioaji', () => ({ cancelOrder: m.cancelOrder, updateOrderPrice: m.updatePrice, updateOrderQty: m.updateQty }));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => true }));
// 現價不開真的行情連線（規則見 hooks/use-live-prices.test.ts）
vi.mock('../hooks/use-live-prices', () => ({ useLivePrices: () => ({ last: null, bid1: null, ask1: null }) }));
vi.mock('../../lib/contracts-cache', () => ({ useContract: () => undefined, ensureContract: () => Promise.resolve(undefined) }));
vi.mock('../../lib/esun/account-details', () => ({ useEsunOrderMeta: () => null }));
vi.mock('./route-badge', () => ({ useRowRoute: () => null, useOrderRoute: () => null, routeBadgeText: () => '' }));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: () => 'acct' }));

import { plainText, revealText, setPrivacyMoney } from '../../lib/privacy';
import type { AppNotice } from '../../lib/trade';
import { closeOrderAction, openOrderAction, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { anyUnsettled, resetUnsettledForTest } from '../lib/unsettled';
import { AMEND_RESULT_MAX_MS, ORDER_ACTION_TEXT, OrderActionSheet } from './order-action-sheet';
import { SlideToConfirm } from './slide-to-confirm';
import { noticeToastKind } from './toast-host';

/** 改價／減量都把送出前的檢查交給 lib */
const gated = { beforeSend: expect.any(Function) };
const sinopac = { account_type: 'S', broker_id: '9A95', account_id: '0123456' };
const esun = { account_type: 'S', broker_id: '8840', account_id: '0099887' };
type Kind = 'price' | 'qty';

function row(account: typeof sinopac, status: Record<string, unknown> = {}, order: Record<string, unknown> = {}): AccountedTrade {
    return {
        account,
        contract: { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null },
        order: { id: 'o1', seqno: 'S1', ordno: 'A0001', action: 'Buy', price: 1080, quantity: 5, price_type: 'LMT', order_type: 'ROD', order_lot: 'Common', account, ...order },
        status: { id: 'o1', status: 'Submitted', order_quantity: 5, deal_quantity: 0, cancel_quantity: 1, modified_price: 0, msg: '', deals: [], ...status },
    } as unknown as AccountedTrade;
}

let view: ReactTestRenderer | undefined;
const slide = () => view!.root.findAll(n => n.type === SlideToConfirm)[0]!;
const notices = () => m.notify.mock.calls.map(c => c[0] as AppNotice);
const plain = () => notices().map(n => ({ ...n, body: plainText(n.body ?? '') }));
const titles = () => notices().map(n => n.title);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** 改價 1080 → 1085，或減量 剩餘 4 → 2（減少 2） */
async function send(kind: Kind) {
    await act(async () => { openOrderAction('o1', kind); });
    const [id, value] = kind === 'price' ? ['order-action-price', '1085'] : ['order-action-qty', '2'];
    await act(async () => {
        view!.root.findAll(n => n.props?.['data-testid'] === id && typeof n.type === 'string')[0]!.props.onChange({ target: { value } });
    });
    await act(async () => { slide().props.onConfirm(); await vi.advanceTimersByTimeAsync(0); });
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.notify.mockReset();
    m.updatePrice.mockReset().mockResolvedValue({});
    m.updateQty.mockReset().mockResolvedValue({});
    m.cancelOrder.mockReset();
    m.reconcile.mockReset().mockResolvedValue(undefined);
    m.trades = [];
    resetMobileUiForTest();
    setResumeGateForTest(null);
    await act(async () => { view = create(createElement(OrderActionSheet)); });
});
afterEach(async () => {
    await tick(AMEND_RESULT_MAX_MS); // 結束還在等的確認，不留到下一個測試
    await act(async () => view?.unmount());
    view = undefined;
    resetUnsettledForTest();
    m.listeners.clear();
    setPrivacyMoney(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe.each([
    // 永豐改價寫在 modified_price；玉山重新讀取後直接是新的委託價
    ['永豐', sinopac, () => row(sinopac, { modified_price: 1085 })],
    ['玉山', esun, () => row(esun, {}, { price: 1085 })],
])('%s', (_broker, account, repriced) => {
    beforeEach(() => { m.trades = [row(account)]; });

    it('改價：先通知已送出，看到新價格才通知已生效；面板關閉、元件卸載後仍通知', async () => {
        await send('price');
        expect(notices()).toEqual([{ kind: 'info', title: '改價已送出', body: '2330 → 1,085；等待確認' }]);
        await act(async () => { closeOrderAction(); });
        await act(async () => view!.unmount());
        view = undefined;
        await tick(1_000);
        expect(titles()).toEqual(['改價已送出']);
        m.trades = [repriced()];
        await tick(1_000);
        expect(notices().slice(1)).toEqual([{ kind: 'ok', title: '改價已生效', body: '2330 → 1,085' }]);
        await tick(30_000);
        expect(m.notify).toHaveBeenCalledTimes(2);
        expect(m.updatePrice).toHaveBeenCalledTimes(1);
    });

    it('減量：以減少量和送出前的已取消量判斷，只減一部分不算', async () => {
        await send('qty');
        expect(m.updateQty).toHaveBeenCalledWith('o1', 2, gated);
        m.trades = [row(account, { cancel_quantity: 2 })];
        await tick(1_000);
        expect(titles()).toEqual(['減量已送出']);
        m.trades = [row(account, { cancel_quantity: 3 })];
        await tick(1_000);
        expect(plain().slice(1)).toEqual([{ kind: 'ok', title: '減量已生效', body: '2330 剩餘 4 → 2 張' }]);
        // 通知之後才打開遮蔽金額：數量帶遮蔽標記，渲染時會遮
        expect(notices().map(n => revealText(n.body!, { priv: false, privMoney: true }))).toEqual(['2330 剩餘 •••••；等待確認', '2330 剩餘 •••••']);
    });

    it('遮蔽金額：減量已送出、已生效的通知遮蔽數量；結果未知要核對，照實顯示', async () => {
        setPrivacyMoney(true);
        await send('qty');
        expect(notices()[0]!.body).toBe('2330 剩餘 •••••；等待確認');
        await tick(30_000);
        expect(notices()[1]).toMatchObject({ kind: 'err', title: '減量結果未知' });
        expect(notices()[1]!.body).toContain('2330 剩餘 4 → 2 張');
        expect(m.updateQty).toHaveBeenCalledTimes(1);
    });

    it.each<[Kind, string]>([['price', '改價'], ['qty', '減量']])('%s 一直沒變：更新委託一次後通知結果未知（琥珀色），不重送', async (kind, label) => {
        await send(kind);
        await tick(30_000);
        expect(m.reconcile).toHaveBeenCalledTimes(1);
        expect(titles()).toEqual([`${label}已送出`, `${label}結果未知`]);
        expect(notices()[1]!.body).toContain('請到委託頁按「更新」核對，勿重送');
        expect(noticeToastKind(notices()[1]!)).toBe('warn');
        expect(m.updatePrice.mock.calls.length + m.updateQty.mock.calls.length).toBe(1);
    });

    it.each<[Kind, string, Record<string, unknown>]>([
        ['price', '成交 4／5，其餘已取消', { status: 'Filled', deal_quantity: 4 }],
        ['qty', '成交 4／5，其餘已取消', { status: 'Filled', deal_quantity: 4 }],
        ['price', '全部成交', { status: 'Filled', deal_quantity: 5, cancel_quantity: 0 }],
        ['price', '已取消', { status: 'Cancelled', cancel_quantity: 5 }],
        ['qty', '已取消', { status: 'Cancelled', cancel_quantity: 5 }],
    ])('%s 期間委託%s：不說成已生效', async (kind, status, ended) => {
        await send(kind);
        m.trades = [row(account, ended)];
        await tick(1_000);
        const label = kind === 'price' ? '改價' : '減量';
        expect(titles()).toEqual([`${label}已送出`, `${label}結果：委託已無未成交量`]);
        expect(notices()[1]).toMatchObject({ kind: 'info', body: expect.stringContaining(`委託目前為「${status}」`) });
        expect(JSON.stringify(notices())).not.toContain('已生效');
    });

    it('被拒的回報：由回報自己通知，這裡不再發', async () => {
        await send('price');
        await act(async () => { m.report!({ kind: 'order', market: 'stock', opType: 'UpdatePrice', opCode: '99', opMsg: '價格錯誤', failed: true, id: 'o1' }); });
        await tick(30_000);
        expect(titles()).toEqual(['改價已送出']);
    });
});

it('讀取委託狀態出錯：不會有未處理的 rejection，通知結果未知', async () => {
    const good = row(sinopac);
    m.trades = [good];
    await send('price');
    m.trades = [{ get order(): never { throw new Error('壞資料'); } }];
    await vi.advanceTimersByTimeAsync(5_000);
    m.trades = [good];
    expect(titles()).toEqual(['改價已送出', '改價結果未知']);
});

it('送出失敗（結果未知）：沿用原本的通知，不啟動結果確認', async () => {
    m.trades = [row(sinopac)];
    m.updatePrice.mockRejectedValue(new Error('timeout'));
    await send('price');
    await tick(30_000);
    expect(titles()).toEqual(['改價失敗或結果未知']);
    expect(anyUnsettled()).toBe(true); // 讀到較晚的委託之前不提示更新版本
    expect(m.reconcile).not.toHaveBeenCalled();
});

it('等待確認時不占用送出的鎖：重新開啟面板可以再操作', async () => {
    m.trades = [row(sinopac)];
    await send('price');
    await act(async () => { openOrderAction('o1', 'menu'); });
    expect(view!.root.findAll(n => n.props?.['data-testid'] === 'order-action-unsettled')).toHaveLength(0);
});

describe.each([['永豐', sinopac], ['玉山', esun]])('%s：減量等待確認期間停用減量', (_broker, account) => {
    const open = (kind: 'price' | 'qty' | 'cancel', id = 'o1') => act(async () => { openOrderAction(id, kind); });
    const type = (id: string, value: string) => act(async () => {
        view!.root.findAll(n => n.props?.['data-testid'] === id && typeof n.type === 'string')[0]!.props.onChange({ target: { value } });
    });
    const confirm = () => act(async () => { slide().props.onConfirm(); await vi.advanceTimersByTimeAsync(0); });
    const locked = { disabled: true, disabledReason: ORDER_ACTION_TEXT.qtyConfirming };
    beforeEach(() => { m.trades = [row(account), row(account, { id: 'o2' }, { id: 'o2', seqno: 'S2', ordno: 'A0002' })]; });

    it('重開面板仍停用，送出當下再擋一次（未送出）；確認後恢復，以新的剩餘量換算', async () => {
        await send('qty');
        await act(async () => view!.unmount()); // 整個元件卸載再掛載也一樣
        await act(async () => { view = create(createElement(OrderActionSheet)); });
        await open('qty');
        await type('order-action-qty', '2');
        expect(slide().props).toMatchObject(locked);
        await confirm();
        expect(m.updateQty).toHaveBeenCalledTimes(1);
        expect(notices().at(-1)).toEqual({ kind: 'err', title: '改量未送出', body: ORDER_ACTION_TEXT.qtyConfirming });

        m.trades = [row(account, { cancel_quantity: 3 })]; // 剩餘 4 → 2
        await tick(1_000);
        expect(titles().at(-1)).toBe('減量已生效');
        await open('qty');
        await type('order-action-qty', '1');
        expect(slide().props.disabled).toBe(false);
        await confirm();
        expect(m.updateQty.mock.calls).toEqual([['o1', 2, gated], ['o1', 1, gated]]);
    });

    it('改單鎖解除時已經接手：送出成功的通知發出當下就擋住', async () => {
        const seen: unknown[] = [];
        let finish!: () => void;
        m.updateQty.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        await send('qty');
        await act(async () => { closeOrderAction(); });
        await open('qty');
        expect(slide().props).toMatchObject({ disabled: true, disabledReason: ORDER_ACTION_TEXT.busy });
        const late = slide().props.onConfirm as () => void; // 停用前就拿到的滑動回呼
        m.notify.mockImplementation((n: AppNotice) => { if (n.title === '減量已送出') { late(); queueMicrotask(late); setTimeout(late, 0); } seen.push(n.title); });
        await act(async () => { finish(); await vi.advanceTimersByTimeAsync(1); });
        expect(m.updateQty).toHaveBeenCalledTimes(1);
        expect(seen[0]).toBe('減量已送出');
        expect(seen).toContain('改量未送出');
    });

    it('改價、刪單與其他委託不受影響；改價等待確認也不停用減量', async () => {
        await send('qty');
        await open('qty', 'o2');
        await type('order-action-qty', '2');
        expect(slide().props.disabled).toBe(false);
        await open('price');
        await type('order-action-price', '1085');
        expect(slide().props.disabled).toBe(false);
        await confirm();
        expect(m.updatePrice).toHaveBeenCalledExactlyOnceWith('o1', 1085, gated);
        await open('cancel');
        expect(slide().props.disabled).toBe(false);
        m.cancelOrder.mockResolvedValue(row(account, { status: 'Cancelled', cancel_quantity: 5 }));
        await confirm();
        expect(m.cancelOrder).toHaveBeenCalledTimes(1);
        await tick(AMEND_RESULT_MAX_MS);

        await send('price');
        await open('qty');
        await type('order-action-qty', '2');
        expect(slide().props.disabled).toBe(false);
    });

    // 最後一次減量之後還有沒有鎖：重新掛載面板看滑動鈕，並實際滑一次
    const qtyLocked = async () => {
        await act(async () => { view?.unmount(); });
        await act(async () => { view = create(createElement(OrderActionSheet)); });
        await open('qty');
        await type('order-action-qty', '1');
        const { disabled, disabledReason } = slide().props;
        if (disabled) expect(disabledReason).toBe(ORDER_ACTION_TEXT.qtyConfirming);
        return disabled as boolean;
    };
    const publish = (trades: unknown[]) => act(async () => { m.trades = trades; [...m.listeners].forEach(l => l()); });
    const badRow = { get order(): never { throw new Error('壞資料'); } };

    it.each<[string, () => void, number]>([
        ['未確認', () => undefined, 30_000],
        ['確認過程拋錯', () => { m.trades = [badRow]; }, 1_000],
    ])('%s：立刻通知，但減量停用到送出後 60 秒', async (_name, setup, ms) => {
        const { trades } = m;
        await send('qty');
        await act(async () => { view!.unmount(); }); // 壞資料只給確認流程看，不讓畫面渲染
        view = undefined;
        setup();
        await vi.advanceTimersByTimeAsync(ms);
        expect(titles()).toEqual(['減量已送出', '減量結果未知']);
        expect(() => m.listeners.forEach(l => l())).not.toThrow(); // 壞資料時的發布不受影響
        m.trades = trades;
        expect(await qtyLocked()).toBe(true);
        await confirm();
        expect(m.updateQty).toHaveBeenCalledTimes(1);
        await publish([...trades]); // 更新後取消量沒變：仍停用
        await tick(AMEND_RESULT_MAX_MS - ms - 1);
        expect(await qtyLocked()).toBe(true);
        await tick(1);
        expect(await qtyLocked()).toBe(false);
        expect(m.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('更新委託卡住沒有回應：60 秒時通知結果未知並恢復', async () => {
        m.reconcile.mockReturnValue(new Promise(() => undefined));
        await send('qty');
        await tick(AMEND_RESULT_MAX_MS - 1);
        expect(await qtyLocked()).toBe(true);
        await tick(1);
        expect(titles()).toEqual(['減量已送出', '減量結果未知']);
        expect(await qtyLocked()).toBe(false);
        expect(m.listeners.size).toBe(0);
    });

    it.each<[string, Record<string, unknown>, boolean]>([
        ['取消量改變', { cancel_quantity: 3 }, true],
        ['取消量只改變一部分', { cancel_quantity: 2 }, true],
        ['已無未成交量', { status: 'Filled', deal_quantity: 4 }, false],
    ])('未確認後看到%s：提早解除並清掉計時器與訂閱', async (_name, status, sendable) => {
        await send('qty');
        await tick(30_000);
        expect(await qtyLocked()).toBe(true);
        expect(m.listeners.size).toBe(1);
        await publish([row(account, status)]);
        expect(m.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        if (sendable) expect(await qtyLocked()).toBe(false);
        expect(titles()).toEqual(['減量已送出', '減量結果未知']); // 不再另發通知
    });

    it('未確認後鎖住期間，改價與刪單照常', async () => {
        await send('qty');
        await tick(30_000);
        await open('price');
        await type('order-action-price', '1085');
        expect(slide().props.disabled).toBe(false);
        await open('cancel');
        expect(slide().props.disabled).toBe(false);
    });

    it('被拒：立即解除', async () => {
        await send('qty');
        await act(async () => { m.report!({ kind: 'order', market: 'stock', opType: 'UpdateQty', opCode: '99', opMsg: '數量錯誤', failed: true, id: 'o1' }); });
        await tick(1_000);
        expect(titles()).toEqual(['減量已送出']);
        expect(await qtyLocked()).toBe(false);
    });
});
