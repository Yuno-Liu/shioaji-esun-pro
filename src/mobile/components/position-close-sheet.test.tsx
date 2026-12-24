// 平倉面板：選數量、市價或限價；限價用真的 useMobileTicket（只替換網路與帳戶），下單函式是替身
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import type { AccountedTrade } from '../../lib/types/order';
import type { AccountedPosition } from '../../lib/types/portfolio';

const m = vi.hoisted(() => ({
    quick: vi.fn(),
    exit: vi.fn(),
    notify: vi.fn(),
    reconcile: vi.fn(),
    info: vi.fn(),
    trading: {} as Record<string, unknown>,
    listeners: new Set<() => void>(),
    live: true,
    contract: undefined as unknown,
    snapshot: { snapshot: undefined as unknown, loading: false },
}));
vi.mock('../../hooks/use-stream', () => ({ useTradingLive: () => m.live }));
vi.mock('../../lib/stream', async original => ({ ...await original<typeof import('../../lib/stream')>(), ensureStream: () => undefined }));
vi.mock('../hooks/use-live-snapshot', () => ({ useLiveSnapshot: () => m.snapshot }));
vi.mock('../../lib/contracts-cache', () => ({ useContract: () => m.contract, ensureContract: async () => undefined }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ accounts: [], loaded: true }), getAccountState: () => ({ accounts: [], loaded: true }), subscribeAccounts: () => () => undefined }));
vi.mock('../../lib/account-tradable', () => ({ canTrade: () => true }));
vi.mock('../../lib/order-account', () => ({ captureSelectedAccount: () => undefined }));
vi.mock('../../lib/risk', () => ({ checkOrderAllowed: () => null, useRiskSettings: () => ({}), dailyLossLimitReached: () => false, getRiskSettings: () => ({}) }));
vi.mock('../../lib/trade', () => ({
    notify: m.notify, placeQuickOrder: m.quick, placeStockExitByShares: m.exit,
    OrderConfirmCancelled: class extends Error { readonly mutationNotStarted = true as const; },
}));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => m.trading,
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
vi.mock('../../lib/shioaji', async original => ({ ...await original<typeof import('../../lib/shioaji')>(), fetchInfo: m.info }));
vi.mock('../../lib/order-outcome', () => ({ reconcileAfterUnknownOutcome: m.reconcile }));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));
vi.mock('../lib/mobile-order', () => ({ submitMobileOrder: vi.fn() }));
vi.mock('../hooks/use-fill-sound', () => ({ rejectionFeedback: () => undefined }));
vi.mock('./route-badge', () => ({ RouteBadge: () => null, useOrderRoute: () => null }));
vi.mock('./cond/cond-entry', () => ({ CondCloseNote: () => null }));

import { beginServerInfoRequest, observeServerInfo, type ServerModeGuard } from '../../lib/server-info-store';
import type { ServerInfo } from '../../lib/shioaji';
import { OrderConfirmCancelled } from '../../lib/trade';
import { notStarted } from '../lib/errors';
import { CLOSE_TEXT } from '../lib/position-close';
import { setResumeGateForTest } from '../lib/resume-gate-runtime';
import { beginOrderDispatch, orderDispatchInFlight, resetTradingActivityForTest } from '../lib/trading-activity';
import { resetUnsettledForTest } from '../lib/unsettled';
import { PositionCloseSheet } from './position-close-sheet';

const acc = { account_type: 'S', broker_id: '9A95', account_id: '1234567', person_id: 'A', signed: true, username: '' };
const c2330 = { exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', limit_up: 1175, limit_down: 963, reference: 1070, day_trade: 'Yes', update_date: '2026/12/24' } as unknown as ContractInfo;
const pos = (over: object = {}) => ({ id: 1, code: '2330', direction: 'Buy', quantity: 3000, price: 1000, last_price: 1085, pnl: 0, yd_quantity: 3000, cond: 'Cash', account: acc, ...over }) as unknown as AccountedPosition;
const working = (quantity: number) => ({
    account: acc, contract: { code: '2330' },
    order: { id: 'a', action: 'Sell', price: 1080, quantity, order_lot: 'Common', order_cond: 'Cash' },
    status: { status: 'Submitted', order_quantity: quantity, deal_quantity: 0, cancel_quantity: 0, deals: [] },
}) as unknown as AccountedTrade;
/** /info 的結果；undefined＝讀不到，環境變成未知 */
const mode = (simulation?: boolean) => observeServerInfo(beginServerInfoRequest(), simulation === undefined ? undefined : { simulation } as ServerInfo);
const snap = (close: number) => ({ code: '2330', close, datetime: '2026-12-24 10:00:00' });

let view: ReactTestRenderer | undefined;
const onClose = vi.fn();
const onBusy = vi.fn();
function state(p: AccountedPosition | undefined, trades: AccountedTrade[] = []) {
    m.trading = { positions: p ? [p] : [], trades, queries: { positions: { updatedAt: 1 }, orders: { updatedAt: 1 } } };
}
const sheet = (p?: AccountedPosition) => <PositionCloseSheet position={p} onClose={onClose} onBusyChange={onBusy} />;
async function open(p = pos(), trades: AccountedTrade[] = []) {
    state(p, trades);
    await act(async () => { view = create(sheet(p)); });
}
async function update(p: AccountedPosition | undefined, trades: AccountedTrade[] = []) {
    state(p, trades);
    await act(async () => { view!.update(sheet(p)); for (const l of m.listeners) l(); });
}
const find = (id: string): ReactTestInstance[] => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => { const found = find(id); expect(found).toHaveLength(1); return found[0]!; };
const text = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : text(c))).join('');
const input = (id: string) => view!.root.find(n => n.type === 'input' && (n.props['data-testid'] === id || n.parent?.props['data-testid'] === id));
const press = (n: ReactTestInstance) => act(async () => { n.props.onClick(); });
const type = (id: string, value: string) => act(async () => { input(id).props.onChange({ target: { value }, currentTarget: { value } }); });
const chip = (label: string) => view!.root.find(n => n.type === 'button' && text(n) === label);
const go = () => press(one('position-close-continue'));
const problem = () => { const p = find('position-close-problem'); return p.length ? text(p[0]!) : null; };

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 24, 2, 0) }); // 台北 10:00
    m.live = true;
    m.contract = c2330;
    m.snapshot = { snapshot: snap(1085), loading: false };
    for (const f of [m.quick, m.exit, m.notify, m.reconcile, m.info, onClose, onBusy]) f.mockReset();
    mode(true);
    setResumeGateForTest({ state: 'ready', resumeSeq: 0, staleAcknowledged: false });
    resetTradingActivityForTest();
    resetUnsettledForTest();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('預設全部、市價：打開面板不送出；按「繼續」才交給 lib（lib 再開確認面板）', async () => {
    await open();
    expect(text(one('position-close-plan'))).toContain('市價賣出 3張（3,000 股）');
    expect(m.exit).not.toHaveBeenCalled();
    await go();
    expect(m.exit).toHaveBeenCalledOnce();
    expect(m.exit.mock.calls[0]!.slice(0, 4)).toEqual([c2330, 'Sell', 3000, acc]);
    expect(onClose).toHaveBeenCalled();
    expect(onBusy.mock.calls).toEqual([[true], [false]]);
});

it('選 1 張：只平 1 張；輸入超過可平的數量照留並擋下，輸入空白不能繼續', async () => {
    await open();
    await type('position-close-qty', '9');
    expect(input('position-close-qty').props.value).toBe('9');
    expect(problem()).toBe(CLOSE_TEXT.pickOver);
    expect(one('position-close-continue').props.disabled).toBe(true);
    await type('position-close-qty', '');
    expect(problem()).toBe(CLOSE_TEXT.pickQuantity);
    expect(one('position-close-continue').props.disabled).toBe(true);
    await type('position-close-qty', '1');
    await go();
    expect(m.exit.mock.calls[0]![2]).toBe(1000);
});

it('場上已有同方向委託：全部只算剩下的；全部被佔用時不能繼續', async () => {
    await open(pos(), [working(2)]);
    expect(text(one('position-close-room'))).toContain('可平倉 1張（場上同方向委託已佔用 2張）');
    await update(pos(), [working(3)]);
    expect(problem()).toBe(CLOSE_TEXT.noRoom);
});

it('選好之後可平的變少：擋下並說明，不自動縮小；確認期間變少也不送', async () => {
    await open();
    await type('position-close-qty', '2');
    await update(pos(), [working(2)]);
    expect(problem()).toBe(CLOSE_TEXT.pickOver);
    await update(pos());
    m.exit.mockImplementation(async (...a: unknown[]) => {
        state(pos({ quantity: 1000 }));
        (a.at(-1) as { beforeSend: () => void }).beforeSend();
    });
    await go();
    expect(text(one('position-close-feedback'))).toContain(CLOSE_TEXT.changed);
    expect(onClose).not.toHaveBeenCalled();
    expect(m.reconcile).not.toHaveBeenCalled();
});

it('數量和單位一起記著：可平的跨過整張時，選的 1 股不會變成 1 張', async () => {
    await open(pos({ quantity: 2001 }));
    await type('position-close-qty', '1');
    await update(pos({ quantity: 2000 })); // 別的裝置賣掉 1 股
    expect(text(one('position-close-plan'))).toContain('市價賣出 1股');
    expect(input('position-close-qty').props.value).toBe('1');
    await go();
    expect(m.exit.mock.calls[0]![2]).toBe(1);
});

it('數量和單位一起記著：選的 2 張不會變成 2 股（步進、一半也一樣）', async () => {
    const odd = { ...working(500), order: { ...working(500).order, order_lot: 'IntradayOdd' } } as AccountedTrade;
    await open();
    await type('position-close-qty', '2');
    await update(pos(), [odd]);
    expect(text(one('position-close-plan'))).toContain('市價賣出 2張（2,000 股）');
    await press(chip('全部'));
    expect(text(one('position-close-plan'))).toContain('2張+500股（2,500 股）');
    await update(pos());
    await press(chip('一半')); // 3 張的一半：1 張
    await update(pos(), [odd]);
    expect(text(one('position-close-plan'))).toContain('市價賣出 1張（1,000 股）');
    await press(chip('全部'));
    await update(pos());
    await press(chip('－')); // 3 張減一：2 張
    await update(pos(), [odd]);
    await go();
    expect(m.exit.mock.calls[0]![2]).toBe(2000);
});

it('選的單位不能用了：擋下、不換算；重新選單位或按「全部」才繼續', async () => {
    await open();
    await press(one('position-close-unit-張')); // 只選單位、數量全部
    await update(pos({ quantity: 700 }));
    expect(problem()).toBe(CLOSE_TEXT.unitGone);
    expect(find('position-close-plan')).toHaveLength(0);
    await go();
    expect(m.exit).not.toHaveBeenCalled();
    await press(chip('全部'));
    expect(text(one('position-close-plan'))).toContain('市價賣出 700股');
    // 選了股之後商品資料才載入，其實是權證（只能整張）
    m.contract = undefined;
    await update(pos());
    await press(one('position-close-unit-股'));
    await type('position-close-qty', '2000');
    m.contract = { ...c2330, code: '2330', security_type: 'WRT' };
    await update(pos());
    expect(problem()).toBe(CLOSE_TEXT.unitGone);
    await press(one('position-close-unit-張')); // 使用者自己改單位：換算成 2 張
    expect(problem()).toBeNull();
    expect(text(one('position-close-plan'))).toContain('市價賣出 2張');
});

it('委託待對帳：看得到的委託照樣扣掉，並說明可能還有其他委託', async () => {
    const pending = () => { (m.trading.queries as { orders: object }).orders = { updatedAt: 1, needsReconcile: true }; };
    await open();
    state(pos(), [working(3)]);
    pending();
    await act(async () => { for (const l of m.listeners) l(); });
    expect(problem()).toBe(CLOSE_TEXT.noRoom);
    expect(text(one('position-close-orders-unknown'))).toBe(CLOSE_TEXT.ordersUnknown);
});

it('按「繼續」當下重讀持倉（畫面還沒跟上）', async () => {
    await open();
    state(pos({ quantity: 1000 }));
    await go();
    expect(m.exit).not.toHaveBeenCalled();
    expect(text(one('position-close-feedback'))).toContain(CLOSE_TEXT.changed);
});

it('斷線、同步中不能繼續；另一筆送出中按「繼續」不送', async () => {
    m.live = false;
    await open();
    expect(one('position-close-continue').props.disabled).toBe(true);
    m.live = true;
    await act(async () => setResumeGateForTest({ state: 'resyncing', resumeSeq: 1, staleAcknowledged: false }));
    expect(one('position-close-continue').props.disabled).toBe(true);
    await act(async () => setResumeGateForTest({ state: 'ready', resumeSeq: 1, staleAcknowledged: false }));
    const release = beginOrderDispatch();
    await go();
    release();
    expect(m.exit).not.toHaveBeenCalled();
    expect(text(one('position-close-feedback'))).toContain(CLOSE_TEXT.dispatchBusy);
});

it('限價：等最新價時留空、不能繼續；到了帶入並標示來源；送出限價與張數', async () => {
    m.snapshot = { snapshot: undefined, loading: true };
    await open();
    await press(one('position-close-limit'));
    expect(input('position-close-price').props.value).toBe('');
    expect(find('position-close-price-awaiting')).toHaveLength(1);
    expect(one('position-close-continue').props.disabled).toBe(true);
    await go(); // 直接觸發也不送
    expect(m.exit).not.toHaveBeenCalled();
    m.snapshot = { snapshot: snap(1085), loading: false };
    await update(pos());
    expect(input('position-close-price').props.value).toBe('1085');
    expect(text(one('position-close-price-source'))).toContain('請確認價格');
    await type('position-close-qty', '2');
    await go();
    expect(m.quick).toHaveBeenCalledOnce();
    expect(m.quick.mock.calls[0]!.slice(0, 4)).toEqual([c2330, 'Sell', 1085, 2]);
    expect(m.quick.mock.calls[0]![4]).toMatchObject({ source: 'manual', orderType: 'ROD', account: acc });
    expect(m.exit).not.toHaveBeenCalled();
});

it('限價：沒有最新價時帶參考價並標示；不符升降單位、超出漲跌停不能繼續', async () => {
    m.snapshot = { snapshot: undefined, loading: false };
    await open();
    await press(one('position-close-limit'));
    expect(input('position-close-price').props.value).toBe('1070');
    expect(text(one('position-close-price-source'))).toContain('參考價');
    for (const bad of ['1070.5', '1200', '0', '']) {
        await type('position-close-price', bad);
        expect(one('position-close-continue').props.disabled).toBe(true);
    }
    expect(m.quick).not.toHaveBeenCalled();
});

it('限價：回前景後價格要重新確認；確認期間又同步過就不送', async () => {
    await open();
    await press(one('position-close-limit'));
    await act(async () => setResumeGateForTest({ state: 'ready', resumeSeq: 1, staleAcknowledged: false }));
    expect(find('position-close-price-stale')).toHaveLength(1);
    expect(one('position-close-continue').props.disabled).toBe(true);
    await press(chip('使用此價格'));
    expect(one('position-close-continue').props.disabled).toBe(false);
    m.quick.mockImplementation(async (...a: unknown[]) => {
        setResumeGateForTest({ state: 'ready', resumeSeq: 2, staleAcknowledged: false });
        (a.at(-1) as { beforeSend: () => void }).beforeSend();
    });
    await go();
    expect(text(one('position-close-feedback'))).toContain(CLOSE_TEXT.priceExpired);
});

it('限價：按「繼續」再取消，自動帶入的價格不算確認過：標示還在，改成零股時清掉', async () => {
    const cancelled = () => m.quick.mockRejectedValueOnce(new (OrderConfirmCancelled as unknown as new () => Error)());
    await open(pos({ quantity: 2000 }));
    await press(one('position-close-limit'));
    cancelled();
    await go();
    expect(m.quick).toHaveBeenCalledOnce();
    expect(text(one('position-close-price-source'))).toContain('快照收盤');
    m.snapshot = { snapshot: snap(1090), loading: false };
    await update(pos({ quantity: 2000 }));
    expect(input('position-close-price').props.value).toBe('1085'); // 按過之後不再自動更改
    await press(one('position-close-unit-股'));
    await type('position-close-qty', '500');
    expect(input('position-close-price').props.value).toBe('');
    expect(one('position-close-continue').props.disabled).toBe(true);
});

it('限價：參考價按「繼續」再取消，標示還在；之後到的成交不改價', async () => {
    m.snapshot = { snapshot: undefined, loading: false };
    await open();
    await press(one('position-close-limit'));
    m.quick.mockRejectedValueOnce(new (OrderConfirmCancelled as unknown as new () => Error)());
    await go();
    expect(text(one('position-close-price-source'))).toContain('參考價');
    m.snapshot = { snapshot: snap(1085), loading: false };
    await update(pos());
    expect(input('position-close-price').props.value).toBe('1070');
});

it('限價：用張選、清空數量時不當成零股，價格不動', async () => {
    await open();
    await press(one('position-close-limit'));
    await type('position-close-qty', '');
    expect(input('position-close-price').props.value).toBe('1085');
    expect(problem()).toBe(CLOSE_TEXT.pickQuantity);
});

it('限價零股：不帶整股價；整張加零股不能一起送限價', async () => {
    await open(pos({ quantity: 3500 }));
    await press(one('position-close-limit'));
    expect(problem()).toBe(CLOSE_TEXT.limitMixed);
    await type('position-close-qty', '500');
    expect(input('position-close-price').props.value).toBe('');
    expect(one('position-close-continue').props.disabled).toBe(true);
    await type('position-close-price', '1080');
    await go();
    expect(m.quick.mock.calls[0]!.slice(1, 4)).toEqual(['Sell', 1080, 500]);
    expect(m.quick.mock.calls[0]![4]).toMatchObject({ orderLot: 'IntradayOdd' });
});

it('結果：取消與未送出留在面板；結果未知關閉、對帳、不重送', async () => {
    await open();
    m.exit.mockRejectedValueOnce(new (OrderConfirmCancelled as unknown as new () => Error)());
    await go();
    expect(text(one('position-close-feedback'))).toBe('已取消');
    m.exit.mockRejectedValueOnce(notStarted('風控擋下'));
    await go();
    expect(text(one('position-close-feedback'))).toBe('未送出：風控擋下');
    expect(onClose).not.toHaveBeenCalled();
    m.exit.mockRejectedValueOnce(new Error('逾時'));
    await go();
    expect(m.reconcile).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(m.exit).toHaveBeenCalledTimes(3);
});

it('送出中面板被卸載：未送出改用通知，不會不見', async () => {
    await open();
    let reject!: (e: Error) => void;
    m.exit.mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    await go();
    await act(async () => view!.unmount());
    view = undefined;
    await act(async () => reject(notStarted('風控擋下')));
    expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', title: CLOSE_TEXT.closeNotSent }));
});

it.each(['market', 'limit'])('環境未知時按「繼續」，等 /info 期間離開頁面（%s）：不交給 lib（不會有確認面板），用通知告知沒送出', async kind => {
    let answer!: () => void;
    m.info.mockImplementation(() => new Promise<void>(r => { answer = () => { mode(true); r(); }; }));
    await open();
    if (kind === 'limit') await press(one('position-close-limit'));
    mode(undefined);
    await go();
    expect(m.info).toHaveBeenCalledOnce();
    await act(async () => view!.unmount());
    view = undefined;
    await act(async () => { answer(); await vi.advanceTimersByTimeAsync(0); });
    expect(m.exit).not.toHaveBeenCalled();
    expect(m.quick).not.toHaveBeenCalled();
    expect(m.notify.mock.calls).toEqual([[{ kind: 'err', title: CLOSE_TEXT.closeNotSent, body: `2330：${CLOSE_TEXT.left}` }]]);
    expect(m.reconcile).not.toHaveBeenCalled();
    expect(orderDispatchInFlight()).toBe(false);
});

it('環境未知時按「繼續」、面板還在：確認和之前相同才交給 lib，帶同一份環境記錄；不同或讀不到就不送', async () => {
    await open();
    for (const [answer, words] of [[false, '正式環境'], [undefined, '還無法確認']] as const) {
        mode(true);
        mode(undefined);
        m.info.mockImplementation(async () => { mode(answer); });
        await go();
        expect(text(one('position-close-feedback'))).toContain(words);
        expect(m.exit).not.toHaveBeenCalled();
    }
    mode(true);
    mode(undefined);
    m.info.mockImplementation(async () => { mode(true); });
    await go();
    expect(m.exit).toHaveBeenCalledOnce();
    const { serverMode } = m.exit.mock.calls[0]![4] as { serverMode: ServerModeGuard };
    expect(serverMode()).toBe(true);
    mode(false);
    expect(serverMode()).toBe(false);
});
