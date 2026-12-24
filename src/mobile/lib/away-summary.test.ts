// 離開期間的整理：數量差額、去重、沒有依據不整理、等讀完才下結論、結果未知不算被拒、不存編號原文
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrderEventReport } from '../../lib/order-report';
import type { AccountedTrade } from '../../lib/types/order';

const h = vi.hoisted(() => ({
    state: {} as Record<string, unknown>,
    gate: 'ready',
    esun: { environmentKnown: true, environment: 'production' },
    trading: new Set<() => void>(),
    gates: new Set<() => void>(),
    order: new Set<(ev: unknown) => void>(),
    notify: vi.fn(),
}));
vi.mock('../../lib/trading-state', () => ({ getTradingState: () => h.state, subscribeTradingState: (l: () => void) => { h.trading.add(l); return () => h.trading.delete(l); } }));
vi.mock('../../lib/stream', () => ({ onOrderEvent: (l: (ev: unknown) => void) => { h.order.add(l); return () => h.order.delete(l); } }));
vi.mock('../../lib/trade', () => ({ notify: h.notify }));
vi.mock('../../lib/account-store', () => ({ getAccountState: () => ({ accounts: [STOCK] }) }));
vi.mock('../../lib/esun', () => ({ esunTradeService: { getSnapshot: () => h.esun } }));
vi.mock('./resume-gate-runtime', () => ({ getResumeGate: () => ({ state: h.gate }), subscribeResumeGate: (l: () => void) => { h.gates.add(l); return () => h.gates.delete(l); } }));

import { AWAY_KEY, awayBaseline, awayItems, startAwaySummary } from './away-summary';
import { AWAY_LINES, awayNotice } from './away-notice';

const STOCK = { account_type: 'S', broker_id: '9A95', account_id: '1234567' };
const T0 = Date.UTC(2026, 11, 24, 2, 0, 0); // 台北 10:00
const trade = (id: string, dealt: number, extra: Record<string, unknown> = {}, placed = T0 - 60_000) => ({
    account: STOCK,
    contract: { code: '2330', name: '台積電', security_type: 'STK' },
    order: { id, seqno: id, ordno: `B${id}`, action: 'Buy', quantity: 5, order_lot: 'Common', account: STOCK },
    status: { id, status: dealt >= 5 ? 'Filled' : 'Submitted', deal_quantity: dealt, cancel_quantity: 0, order_ts: placed / 1000, status_code: '', msg: '', deals: [], ...extra },
}) as unknown as AccountedTrade;
const REFUSED = { status: 'Failed', status_code: '88', msg: '餘額不足' };
const deal = (tradeId: string, quantity: number, eventId: string) =>
    ({ kind: 'deal', market: 'stock', code: '2330', action: 'Buy', price: 1, quantity, seqno: tradeId, ordno: `B${tradeId}`, tradeId, orderLot: 'Common', eventId, raw: {} }) as OrderEventReport;
const refusal = (id: string) =>
    ({ kind: 'order', market: 'stock', opType: 'New', opCode: '88', opMsg: '餘額不足', failed: true, code: '2330', id, eventId: `r${id}`, raw: {} }) as unknown as OrderEventReport;
const stateOf = (trades: AccountedTrade[], extra: Record<string, unknown> = {}) => ({ trades, ordersSnapshotEnv: 'local|production', loading: false, queries: { orders: { updatedAt: T0 } }, ...extra });
const base = (trades: AccountedTrade[]) => awayBaseline(stateOf(trades) as never, [STOCK], T0)!;

describe('awayItems', () => {
    const later = T0 + 600_000;

    it('只列離開後增加的成交量；沒變的不列', () => {
        const items = awayItems(base([trade('1', 2), trade('2', 5)]), [trade('1', 4), trade('2', 5)], later);
        expect(items).toEqual([expect.objectContaining({ tradeId: '1', kind: 'filled', quantity: 2, unit: '張', side: '買進', partial: true })]);
    });

    it('被拒：離開前已被拒的不列；結果未知不說被拒', () => {
        const before = base([trade('1', 0), trade('2', 0, REFUSED), trade('3', 0)]);
        const now = [trade('1', 0, REFUSED), trade('2', 0, REFUSED), trade('3', 0, { status: 'Failed', status_code: '74010', msg: '處理中, 請再確認委託狀態' })];
        expect(awayItems(before, now, later).map(i => [i.tradeId, i.kind])).toEqual([['1', 'rejected']]);
    });

    it('已在畫面上跳過通知的成交與被拒要扣掉', () => {
        const before = base([trade('1', 0), trade('2', 0)]);
        const now = [trade('1', 5), trade('2', 0, REFUSED)];
        expect(awayItems(before, now, later, [deal('1', 2, 'a'), refusal('2')])).toEqual([expect.objectContaining({ tradeId: '1', quantity: 3 })]);
        expect(awayItems(before, now, later, [deal('1', 5, 'a'), refusal('2')])).toEqual([]);
    });

    it('回來之後才下的單、離開前沒讀過的帳戶的舊單都不算離開期間', () => {
        expect(awayItems(base([]), [trade('9', 5, {}, later + 1_000)], later)).toEqual([]);
        const noAccount = { ...base([]), accounts: [] };
        expect(awayItems(noAccount, [trade('9', 5)], later)).toEqual([]);
        expect(awayItems(noAccount, [trade('9', 5, {}, T0 + 1_000)], later)).toHaveLength(1);
    });

    it('編號隔天重複使用：當成另一筆', () => {
        const day2 = T0 + 86_400_000;
        const items = awayItems(base([trade('1', 5)]), [trade('1', 5, {}, day2)], day2 + 60_000);
        expect(items).toEqual([expect.objectContaining({ tradeId: '1', quantity: 5 })]);
    });

    it('委託沒有完整讀過就沒有依據；紀錄裡沒有帳號、商品或委託編號原文', () => {
        expect(awayBaseline(stateOf([trade('1', 1)], { ordersSnapshotEnv: null }) as never, [STOCK], T0)).toBeNull();
        expect(JSON.stringify(base([trade('SECRETID', 1)]))).not.toMatch(/SECRETID|1234567|9A95|2330|台積電/);
    });
});

describe('awayNotice', () => {
    const item = (tradeId: string, kind: 'filled' | 'rejected') => ({ tradeId, kind, code: '2330', name: '台積電', side: '買進' as const, quantity: 3, unit: '張', partial: false });
    it('標題寫筆數、有被拒用錯誤樣式、內文最多三筆', () => {
        const n = awayNotice([item('1', 'filled'), item('2', 'filled'), item('3', 'filled'), item('4', 'rejected')])!;
        expect(n).toMatchObject({ kind: 'err', title: '離開期間：3 筆委託有成交、1 筆被拒' });
        expect(n.body!.split('\n')).toHaveLength(AWAY_LINES + 1);
        expect(n.body).toContain('等 4 筆');
        expect(n.orders).toHaveLength(4);
        expect(awayNotice([])).toBeNull();
    });
    it('數量帶遮蔽標記，不直接寫進內文', () => {
        expect(awayNotice([item('1', 'filled')])!.body).not.toContain('成交 3 張');
    });
});

describe('startAwaySummary', () => {
    let stop: () => void;
    let doc: EventTarget & { visibilityState: string };
    const store = new Map<string, string>();
    const set = (visible: boolean) => { doc.visibilityState = visible ? 'visible' : 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); };
    const update = async (trades: AccountedTrade[], extra = {}) => { h.state = stateOf(trades, extra); h.trading.forEach(l => l()); await vi.advanceTimersByTimeAsync(1); };
    const gate = async (s: string) => { h.gate = s; h.gates.forEach(l => l()); await vi.advanceTimersByTimeAsync(1); };
    const report = (ev: OrderEventReport) => h.order.forEach(l => l(ev));
    const body = () => h.notify.mock.calls.map(c => c[0].orders.map((o: { tradeId: string; quantity: number }) => [o.tradeId, o.quantity]));

    beforeEach(() => {
        vi.useFakeTimers({ now: T0 });
        store.clear();
        h.notify.mockClear();
        h.gate = 'ready';
        h.esun = { environmentKnown: true, environment: 'production' };
        h.state = stateOf([trade('1', 0)]);
        doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
        vi.stubGlobal('document', doc);
        vi.stubGlobal('window', new EventTarget());
        vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
        stop = () => undefined;
    });
    afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

    async function away(ms = 60_000) {
        set(false);
        await vi.advanceTimersByTimeAsync(ms);
        h.gate = 'resyncing';
        set(true);
        await vi.advanceTimersByTimeAsync(1);
    }

    it('第一次開、沒有離開紀錄：不整理', async () => {
        h.state = stateOf([trade('1', 5)]);
        stop = startAwaySummary();
        await update([trade('1', 5)]);
        expect(h.notify).not.toHaveBeenCalled();
    });

    it('同步完成前不下結論；完成後只整理一次', async () => {
        stop = startAwaySummary();
        await away();
        await update([trade('1', 5)]);
        expect(h.notify).not.toHaveBeenCalled();
        await gate('ready');
        await update([trade('1', 5)]);
        expect(body()).toEqual([[['1', 5]]]);
        expect(store.has(AWAY_KEY)).toBe(false);
    });

    it('資料可能過期且沒看到變動：繼續等；有變動就附上可能不完整', async () => {
        stop = startAwaySummary();
        await away();
        await gate('stale-data');
        expect(h.notify).not.toHaveBeenCalled();
        await update([trade('1', 2)]);
        expect(h.notify).toHaveBeenCalledTimes(1);
        expect(h.notify.mock.calls[0]![0].note).toContain('還沒讀到');
    });

    it('離開不到 5 秒不整理；看得到畫面時收到的回報不重複', async () => {
        stop = startAwaySummary();
        await away(3_000);
        await update([trade('1', 5)]);
        await gate('ready');
        expect(h.notify).not.toHaveBeenCalled();

        await update([trade('1', 0)]);
        await away();
        report(deal('1', 2, 'e1'));
        report(deal('1', 2, 'e1'));
        await update([trade('1', 5)]);
        await gate('ready');
        expect(body()).toEqual([[['1', 3]]]);
    });

    it('還沒整理就又離開：沿用第一次離開的紀錄，已跳過通知的不重複', async () => {
        stop = startAwaySummary();
        await away();
        report(deal('1', 2, 'e1'));
        h.state = stateOf([trade('1', 3)]);
        await away(1_000);
        await update([trade('1', 5)]);
        await gate('ready');
        expect(body()).toEqual([[['1', 3]]]);
    });

    it('頁面被系統丟掉後重新開啟：用存下的紀錄接著比，讀完委託才整理', async () => {
        stop = startAwaySummary();
        set(false);
        stop();
        expect(store.has(AWAY_KEY)).toBe(true);
        await vi.advanceTimersByTimeAsync(600_000);
        doc.visibilityState = 'visible';
        h.state = stateOf([], { ordersSnapshotEnv: null });
        stop = startAwaySummary();
        await vi.advanceTimersByTimeAsync(1);
        expect(store.has(AWAY_KEY)).toBe(false);
        expect(h.notify).not.toHaveBeenCalled();
        await update([trade('1', 5)]);
        expect(body()).toEqual([[['1', 5]]]);
    });

    it('換到模擬或別的伺服器：不比', async () => {
        stop = startAwaySummary();
        await away();
        h.gate = 'ready';
        await update([trade('1', 5)], { ordersSnapshotEnv: 'local|simulation' });
        await update([trade('1', 5)]);
        expect(h.notify).not.toHaveBeenCalled();
    });

    it('壞掉的紀錄當成沒有', async () => {
        store.set(AWAY_KEY, '{"v":1');
        h.state = stateOf([trade('1', 5)]);
        stop = startAwaySummary();
        await update([trade('1', 5)]);
        expect(h.notify).not.toHaveBeenCalled();
    });
});
