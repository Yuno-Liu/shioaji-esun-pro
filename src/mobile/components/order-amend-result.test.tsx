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
    reconcile: vi.fn(async (): Promise<void> => undefined),
    report: null as ((r: unknown) => void) | null,
}));
vi.mock('../../lib/trading-state', () => ({
    useTradingState: () => ({ trades: m.trades }),
    getTradingState: () => ({ trades: m.trades }),
    reconcileOrdersOnce: m.reconcile,
}));
vi.mock('../../lib/stream', async original => ({
    ...await original<object>(),
    onOrderEvent: (l: (r: unknown) => void) => { m.report = l; return () => undefined; },
}));
vi.mock('../../lib/trade', () => ({ notify: m.notify, assertTradingLive: () => undefined }));
vi.mock('../../lib/shioaji', () => ({ cancelOrder: vi.fn(), updateOrderPrice: m.updatePrice, updateOrderQty: m.updateQty }));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => true }));
vi.mock('../../lib/contracts-cache', () => ({ useContract: () => undefined, ensureContract: () => Promise.resolve(undefined) }));
vi.mock('../../lib/esun/account-details', () => ({ useEsunOrderMeta: () => null }));
vi.mock('../../lib/privacy', () => ({ usePrivacyMode: () => false }));
vi.mock('./route-badge', () => ({ useRowRoute: () => null, useOrderRoute: () => null, routeBadgeText: () => '' }));
vi.mock('./account-switch-sheet', () => ({ mobileAccountLabel: () => 'acct' }));

import type { AppNotice } from '../../lib/trade';
import { closeOrderAction, openOrderAction, resetMobileUiForTest } from '../lib/mobile-store';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { OrderActionSheet } from './order-action-sheet';
import { SlideToConfirm } from './slide-to-confirm';
import { noticeToastKind } from './toast-host';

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
    m.reconcile.mockReset().mockResolvedValue(undefined);
    m.trades = [];
    resetMobileUiForTest();
    setResumeGateForTest(null);
    await act(async () => { view = create(createElement(OrderActionSheet)); });
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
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
        expect(m.updateQty).toHaveBeenCalledWith('o1', 2);
        m.trades = [row(account, { cancel_quantity: 2 })];
        await tick(1_000);
        expect(titles()).toEqual(['減量已送出']);
        m.trades = [row(account, { cancel_quantity: 3 })];
        await tick(1_000);
        expect(notices().slice(1)).toEqual([{ kind: 'ok', title: '減量已生效', body: '2330 剩餘 4 → 2 張' }]);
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
        ['price', '全部成交', { status: 'Filled', deal_quantity: 4 }],
        ['qty', '全部成交', { status: 'Filled', deal_quantity: 4 }],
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
    expect(m.reconcile).not.toHaveBeenCalled();
});

it('等待確認時不占用送出的鎖：重新開啟面板可以再操作', async () => {
    m.trades = [row(sinopac)];
    await send('price');
    await act(async () => { openOrderAction('o1', 'menu'); });
    expect(view!.root.findAll(n => n.props?.['data-testid'] === 'order-action-unsettled')).toHaveLength(0);
});
