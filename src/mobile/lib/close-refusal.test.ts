// 平倉送出成功之後才被退回：重讀持倉才說「部位還在」、同一筆只說一次、離開期間發生的回來後也會說、
// 現股／融資／融券各看各的部位、整張＋零股只有整張送成時也說得對
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrderEventReport } from '../../lib/order-report';
import { plainText } from '../../lib/privacy';
import type { AccountedTrade } from '../../lib/types/order';

const h = vi.hoisted(() => ({
    state: {} as Record<string, unknown>,
    gate: 'ready',
    trading: new Set<() => void>(),
    gates: new Set<() => void>(),
    read: vi.fn(async () => undefined),
    notify: vi.fn(),
}));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => h.state,
    subscribeTradingState: (l: () => void) => { h.trading.add(l); return () => h.trading.delete(l); },
    retryPositions: h.read,
}));
vi.mock('../../lib/stream', () => ({ onOrderEvent: () => () => undefined }));
vi.mock('../../lib/trade', () => ({ notify: h.notify }));
vi.mock('../../lib/account-store', () => ({ getAccountState: () => ({ accounts: [] }) }));
vi.mock('../../lib/esun', () => ({ esunTradeService: { getSnapshot: () => ({ environmentKnown: false }) } }));
vi.mock('./resume-gate-runtime', () => ({ getResumeGate: () => ({ state: h.gate }), subscribeResumeGate: (l: () => void) => { h.gates.add(l); return () => h.gates.delete(l); } }));

import { awayBaseline, awayItems } from './away-summary';
import { CLOSE_READ_WAIT_MS, CLOSE_REST_WAIT_MS, CLOSE_SYNC_WAIT_MS, CLOSE_TRACK_MS, CLOSES_KEY, closeRefusalTells, resetCloseRefusalForTest, startCloseRefusals, watchClose } from './close-refusal';
import { claimOrderNotice, resetOrderNoticeClaimForTest, shownNotices } from './order-notice-claim';
import type { ClosePlan } from './position-close';

const T0 = Date.UTC(2026, 11, 24, 2, 0, 0); // 台北 10:00
const STOCK = { account_type: 'S', broker_id: '9A95', account_id: '1234567' };
const FUT = { account_type: 'F', broker_id: 'F002000', account_id: '7654321' };
const c2330 = { code: '2330', name: '台積電', security_type: 'STK', target_code: null };
const txf = { code: 'TXFL6', name: '臺股期貨12', security_type: 'FUT', target_code: null };
const stockPlan = (over: object = {}) => ({ kind: 'stock', account: STOCK, contract: c2330, action: 'Sell', shares: 3000, ...over }) as unknown as ClosePlan;
const futPlan = (over: object = {}) => ({ kind: 'futures', account: FUT, contract: txf, action: 'Sell', lots: 2, ...over }) as unknown as ClosePlan;
const REFUSED = { status: 'Failed', status_code: '88', msg: '集保庫存不足 3 張' };
function row(id: string, over: { status?: object; order?: object; futures?: boolean; placed?: number } = {}): AccountedTrade {
    const account = over.futures ? FUT : STOCK;
    return {
        account, contract: over.futures ? txf : c2330,
        order: { id, seqno: id, ordno: `B${id}`, action: 'Sell', quantity: over.futures ? 2 : 3, order_lot: 'Common', account, ...over.order },
        status: { id, status: 'Submitted', status_code: '', msg: '', deal_quantity: 0, cancel_quantity: 0, order_ts: (over.placed ?? T0) / 1000, deals: [], ...over.status },
    } as unknown as AccountedTrade;
}
const held = (quantity = 3000, over: object = {}) => ({ account: STOCK, code: '2330', direction: 'Buy', quantity, yd_quantity: quantity, cond: 'Cash', ...over });
const heldFut = (quantity = 2) => ({ account: FUT, code: 'TXFL6', direction: 'Buy', quantity });
const refusal = (id: string, over: object = {}) => ({
    kind: 'order', market: 'stock', opType: 'New', opCode: '88', opMsg: '集保庫存不足 3 張', failed: true, code: '2330', name: '台積電', action: 'Sell',
    price: 0, quantity: 3, priceType: 'MKT', orderLot: 'Common', id, seqno: id, ordno: '00', raw: {}, eventId: `e${id}`, ...over,
}) as unknown as OrderEventReport;

let visibility: 'visible' | 'hidden' = 'visible';
let doc: EventTarget;
let store: Map<string, string>;
let stop: () => void = () => undefined;
const setState = (patch: Record<string, unknown>) => { h.state = { ...h.state, ...patch }; };
const publish = (patch: Record<string, unknown> = {}) => { setState(patch); h.trading.forEach(l => l()); };
const setVisible = (v: typeof visibility) => { visibility = v; doc.dispatchEvent(new Event('visibilitychange')); };
/** 重讀持倉成功：這時的持倉 */
const readsAs = (positions: unknown[], query: object = {}) => h.read.mockImplementation(async () => {
    setState({ positions, queries: { positions: { updatedAt: Date.now(), error: null, needsReconcile: false, ...query } } });
});
/** 回到前景時 ResumeGate 才進入 resyncing；它的監聽比這裡晚登記（外層元件的 effect 後執行） */
const resyncOnReturn = () => doc.addEventListener('visibilitychange', () => { if (visibility === 'visible') h.gate = 'resyncing'; });
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
/** 送出成功並出現在委託清單 */
function sent(trades: AccountedTrade[], plan = stockPlan()) {
    const watch = watchClose(plan)!;
    watch.sending();
    setState({ trades });
    watch.sent(trades);
    watch.done();
}
const said = () => h.notify.mock.calls.map(c => { const n = c[0] as { title: string; body: string }; return [n.title, plainText(n.body)]; });
const text = () => JSON.stringify(said());

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    visibility = 'visible';
    doc = new EventTarget();
    Object.defineProperty(doc, 'visibilityState', { get: () => visibility });
    vi.stubGlobal('document', doc);
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    h.gate = 'ready';
    h.notify.mockReset();
    h.read.mockReset();
    h.state = { positions: [held()], trades: [], ordersSnapshotEnv: 'local|production', queries: { positions: { updatedAt: T0 - 1, error: null, needsReconcile: false } } };
    readsAs([held()]);
    resetCloseRefusalForTest();
    resetOrderNoticeClaimForTest();
    stop = startCloseRefusals();
});
afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('平倉送出後被退回', () => {
    it('重讀持倉後說部位還在與券商的原因；一般通知不跳、通知紀錄的那一則不列，只說一次', async () => {
        sent([row('1')]);
        await flush(3_000);
        expect(h.notify).not.toHaveBeenCalled();
        const show = vi.fn();
        expect(claimOrderNotice(refusal('1'), show)).toBe(true);
        publish({ trades: [row('1', { status: REFUSED })] });
        await flush();
        expect(show).not.toHaveBeenCalled();
        expect(h.read).toHaveBeenCalledTimes(1);
        expect(said()).toHaveLength(1);
        expect(said()[0]![0]).toBe('平倉沒有成功，部位還在');
        expect(text()).toContain('台積電 2330 賣出');
        expect(text()).toContain('券商回覆「集保庫存不足');
        expect(text()).not.toContain('請看持倉確認');
        const general = { kind: 'err' as const, title: '委託失敗 2330', body: '賣出 2330 台積電 3 張 市價 ｜ 集保庫存不足 3 張（代碼 88）', ts: Date.now() };
        const other = { ...general, ts: general.ts + 60_000 };
        expect(shownNotices([general, other])).toEqual([other]);
        // 重複的回報、之後的更新都不再說
        expect(claimOrderNotice(refusal('1'), show)).toBe(true);
        publish();
        await flush(60_000);
        expect(said()).toHaveLength(1);
    });

    it.each([
        ['持倉讀取失敗', () => readsAs([held()], { error: '讀取失敗' })],
        ['持倉待對帳', () => readsAs([held()], { needsReconcile: true })],
        ['這筆持倉的數量還不確定', () => readsAs([held(3000, { doubtful: 1000 })])],
        ['沒有讀到（被其他讀取吸收）', () => { h.read.mockImplementation(async () => undefined); }],
        ['已經沒有持倉', () => readsAs([])],
        ['剩下的比這次要平的少', () => readsAs([held(2000)])],
        ['只有融資的持倉', () => readsAs([held(3000, { cond: 'MarginTrading' })])],
        ['同一檔剛有別的賣出成交', () => setState({ trades: [row('1'), row('2', { status: { status: 'Filled', deal_quantity: 3, deals: [{ ts: T0 / 1000 }] } })] })],
    ])('%s：不說部位還在，請使用者看持倉', async (_name, arrange) => {
        sent([row('1')]);
        arrange();
        claimOrderNotice(refusal('1'), vi.fn());
        await flush();
        expect(said()).toHaveLength(1);
        expect(said()[0]![0]).toBe('平倉沒有成功');
        expect(said()[0]![1]).toContain('請看持倉確認');
    });

    it('持倉一直讀不完：等到上限就先說明', async () => {
        sent([row('1')]);
        h.read.mockImplementation(() => new Promise<undefined>(() => undefined));
        claimOrderNotice(refusal('1'), vi.fn());
        await flush(CLOSE_READ_WAIT_MS - 1);
        expect(h.notify).not.toHaveBeenCalled();
        await flush(1);
        expect(said()[0]![1]).toContain('請看持倉確認');
    });

    it('期貨被交易所退單：數量用原本的委託', async () => {
        readsAs([heldFut()]);
        sent([row('9', { futures: true })], futPlan());
        const back = refusal('9', { market: 'futures', opType: 'Reject', opCode: '00', opMsg: '超過價格限制', failed: false, code: 'TXFL6', name: '', quantity: 0 });
        expect(claimOrderNotice(back, vi.fn())).toBe(true);
        await flush();
        expect(said()).toEqual([['平倉沒有成功，部位還在', expect.stringContaining('臺股期貨12 TXFL6 賣出')]]);
        expect(text()).toMatch(/2[^0-9]* 口：券商回覆「超過價格限制」/);
    });

    it('整張與零股兩筆：只有一筆被退回時說是一部分；兩筆都被退回合成一則', async () => {
        const legs = () => [row('1', { order: { quantity: 1 } }), row('2', { order: { quantity: 500, order_lot: 'IntradayOdd' } })];
        readsAs([held(1500)]);
        sent(legs(), stockPlan({ shares: 1500 }));
        claimOrderNotice(refusal('2'), vi.fn());
        await flush();
        expect(said()[0]![0]).toBe('有一部分平倉沒有成功');
        expect(said()[0]![1]).toContain('這部分的部位還在');

        h.notify.mockClear();
        resetCloseRefusalForTest();
        sent(legs(), stockPlan({ shares: 1500 }));
        claimOrderNotice(refusal('1'), vi.fn());
        claimOrderNotice(refusal('2'), vi.fn());
        await flush();
        expect(said()).toHaveLength(1);
        expect(said()[0]![0]).toBe('平倉沒有成功，部位還在');
    });

    it('整張那筆讀持倉的途中零股也被退回：再讀一次後合成一則', async () => {
        const legs = [row('1', { order: { quantity: 1 } }), row('2', { order: { quantity: 500, order_lot: 'IntradayOdd' } })];
        sent(legs, stockPlan({ shares: 1500 }));
        const late = h.read.getMockImplementation()!;
        h.read.mockImplementationOnce(async () => { claimOrderNotice(refusal('2'), vi.fn()); return late(); });
        claimOrderNotice(refusal('1'), vi.fn());
        await flush(1);
        expect(h.read).toHaveBeenCalledTimes(2);
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
    });

    it('好幾檔一起被退回：只讀一次持倉，每檔各說一則；讀取開始後才被退回的再讀一次', async () => {
        const codes = ['2330', '2317', '2454', '2603'];
        const at = (i: number, over: object = {}) => ({ ...row(String(i), over), contract: { ...c2330, code: codes[i]!, name: '' } }) as unknown as AccountedTrade;
        for (const i of [0, 1, 2, 3]) sent([at(i)]);
        setState({ trades: codes.map((_, i) => at(i)) });
        const positions = codes.map(code => held(3000, { code }));
        readsAs(positions);
        const full = h.read.getMockImplementation()!;
        h.read.mockImplementationOnce(async () => { claimOrderNotice(refusal('3', { code: codes[3] }), vi.fn()); return full(); });
        // 一筆從回報得知，兩筆從委託清單得知
        claimOrderNotice(refusal('0', { code: codes[0] }), vi.fn());
        publish({ trades: codes.map((_, i) => at(i, i === 1 || i === 2 ? { status: REFUSED } : {})) });
        await flush(1);
        expect(h.read).toHaveBeenCalledTimes(2);
        expect(said().map(s => s[0])).toEqual(codes.map(() => '平倉沒有成功，部位還在'));
        expect(said().map(s => codes.find(c => s[1]!.includes(c)))).toEqual(codes);
    });

    it('原因裡的證件號與帳號不寫出來', async () => {
        sent([row('1')]);
        claimOrderNotice(refusal('1', { opMsg: 'A123456789 帳戶 12345678 不可賣出' }), vi.fn());
        await flush();
        expect(text()).not.toMatch(/A123456789|12345678/);
    });
});

describe('回報比券商的回應早到', () => {
    it('先保留；回應出來是這一筆就由這裡說明，不是就照常顯示', async () => {
        const watch = watchClose(stockPlan())!;
        watch.sending();
        const mine = vi.fn();
        const other = vi.fn();
        expect(claimOrderNotice(refusal('1'), mine)).toBe(true);
        expect(claimOrderNotice(refusal('x'), other)).toBe(true);
        // 別檔、別的方向不保留
        expect(claimOrderNotice(refusal('y', { code: '2317' }), vi.fn())).toBe(false);
        expect(claimOrderNotice(refusal('y', { action: 'Buy' }), vi.fn())).toBe(false);
        setState({ trades: [row('1', { status: REFUSED })] });
        watch.sent([row('1')]);
        watch.done();
        await flush();
        expect(mine).not.toHaveBeenCalled();
        expect(other).toHaveBeenCalledTimes(1);
        expect(said()).toHaveLength(1);
    });
    it('券商很久才回應：通知中心照收到回報的時間對上，不留下一般的那一則', async () => {
        const watch = watchClose(stockPlan())!;
        watch.sending();
        claimOrderNotice(refusal('1'), vi.fn());
        const general = { kind: 'err' as const, title: '委託失敗 2330', body: '賣出 2330 台積電 3 張 市價 ｜ 集保庫存不足 3 張（代碼 88）', ts: Date.now() };
        await flush(20_000);
        setState({ trades: [row('1')] });
        watch.sent([row('1')]);
        watch.done();
        await flush();
        expect(said()).toHaveLength(1);
        expect(shownNotices([general])).toEqual([]);
    });
    it('說明這邊出錯：平倉的結果照舊，其他保留的回報照樣顯示', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const watch = watchClose(stockPlan())!;
        watch.sending();
        const broken = vi.fn(() => { throw new Error('畫面出錯'); });
        const show = vi.fn();
        claimOrderNotice(refusal('8'), broken);
        claimOrderNotice(refusal('9'), show);
        expect(() => watch.sent([{ order: { get id(): string { throw new Error('資料不完整'); } } }] as never)).not.toThrow();
        expect(() => watch.done()).not.toThrow();
        expect(broken).toHaveBeenCalledTimes(1);
        expect(show).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });

    it('送出失敗：保留的回報照常顯示', async () => {
        const watch = watchClose(stockPlan())!;
        watch.sending();
        const show = vi.fn();
        claimOrderNotice(refusal('1'), show);
        watch.done();
        await flush();
        expect(show).toHaveBeenCalledTimes(1);
        expect(h.notify).not.toHaveBeenCalled();
        expect(claimOrderNotice(refusal('2'), show)).toBe(false);
    });
});

describe('融資賣出、融券買進被退回', () => {
    const margin = (over: object = {}) => held(3000, { cond: 'MarginTrading', ...over });
    const short = (over: object = {}) => held(3000, { cond: 'ShortSelling', direction: 'Sell', ...over });
    const mRow = (id: string, over: { status?: object } = {}) => row(id, { ...over, order: { order_cond: 'MarginTrading' } });
    const marginPlan = () => stockPlan({ orderCond: 'MarginTrading' });

    it('融資賣出：融資的部位還在就這樣說，並寫明是融資', async () => {
        readsAs([margin()]);
        sent([mRow('1')], marginPlan());
        const show = vi.fn();
        expect(claimOrderNotice(refusal('1'), show)).toBe(true);
        await flush();
        expect(show).not.toHaveBeenCalled();
        expect(said()).toEqual([['平倉沒有成功，部位還在', expect.stringContaining('台積電 2330 融資賣出')]]);
        expect(JSON.parse(store.get(CLOSES_KEY)!)[0].cond).toBe('MarginTrading');
        expect(store.get(CLOSES_KEY)).not.toMatch(/1234567|9A95|2330/);
    });
    it('融券買進：融券空單還在就這樣說，並寫明是融券', async () => {
        readsAs([short()]);
        sent([row('1', { order: { action: 'Buy', order_cond: 'ShortSelling' } })], stockPlan({ orderCond: 'ShortSelling', action: 'Buy' }));
        claimOrderNotice(refusal('1', { action: 'Buy' }), vi.fn());
        await flush();
        expect(said()).toEqual([['平倉沒有成功，部位還在', expect.stringContaining('台積電 2330 融券買進')]]);
    });
    it.each([
        ['融資平倉，只剩現股', 'MarginTrading', 'Sell', () => [held()]],
        ['融資平倉，融資不夠、現股很多', 'MarginTrading', 'Sell', () => [held(9000), margin({ quantity: 1000 })]],
        ['融券回補，只有現股空單', 'ShortSelling', 'Buy', () => [held(3000, { direction: 'Sell' })]],
        ['融券回補，只有融資', 'ShortSelling', 'Buy', () => [margin()]],
        ['現股平倉，只剩融資', undefined, 'Sell', () => [margin()]],
    ])('%s：別種部位不算，不說部位還在', async (_n, orderCond, action, positions) => {
        readsAs(positions());
        sent([row('1', { order: { action, ...(orderCond ? { order_cond: orderCond } : {}) } })], stockPlan({ action, ...(orderCond ? { orderCond } : {}) }));
        claimOrderNotice(refusal('1', { action }), vi.fn());
        await flush();
        expect(said()).toEqual([['平倉沒有成功', expect.stringContaining('請看持倉確認')]]);
    });
    it('同一檔的現股與融資同時平倉、都被退回：各說各的，一筆一則', async () => {
        readsAs([held(), margin({ quantity: 1000 })]);
        const cash = row('1', { order: { order_cond: 'Cash' } });
        sent([cash]);
        sent([mRow('2')], marginPlan());
        setState({ trades: [cash, mRow('2')] });
        claimOrderNotice(refusal('1'), vi.fn());
        claimOrderNotice(refusal('2'), vi.fn());
        await flush();
        // 融資只剩 1,000 股，不拿現股的 3,000 股湊
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在', '平倉沒有成功']);
        expect(said()[0]![1]).toContain('2330 賣出');
        expect(said()[1]![1]).toContain('2330 融資賣出');
    });
    it.each([['Cash', '平倉沒有成功，部位還在'], ['MarginTrading', '平倉沒有成功'], [undefined, '平倉沒有成功']])('同一檔剛有 %s 的賣出成交：同一種或分不出來才不說部位還在', async (order_cond, title) => {
        readsAs([margin()]);
        sent([mRow('1')], marginPlan());
        setState({ trades: [mRow('1'), row('2', { order: { order_cond }, status: { status: 'Filled', deal_quantity: 3, deals: [{ ts: T0 / 1000 }] } })] });
        claimOrderNotice(refusal('1'), vi.fn());
        await flush();
        expect(said().map(s => s[0])).toEqual([title]);
    });
    it('重新開啟後仍記得是融資；目前線上版本存的紀錄（沒有這個欄位）照常讀得到，算現股', async () => {
        sent([mRow('1')], marginPlan());
        sent([row('2')]);
        const saved = JSON.parse(store.get(CLOSES_KEY)!) as Record<string, unknown>[];
        expect(saved.map(c => c.cond)).toEqual(['MarginTrading', undefined]);
        expect(Object.keys(saved[1]!).sort()).toEqual(['at', 'env', 'ev', 'group', 'key']);
        stop();
        resetCloseRefusalForTest();
        readsAs([held()]);
        stop = startCloseRefusals();
        publish({ trades: [mRow('1', { status: REFUSED }), row('2', { status: REFUSED })] });
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功', '平倉沒有成功，部位還在']);
    });
});

describe('整張＋零股，零股那筆沒有送成', () => {
    const lot = (over: { status?: object } = {}) => row('1', { ...over, order: { quantity: 1 } });
    const oddRow = (over: { status?: object } = {}) => row('2', { ...over, order: { quantity: 500, order_lot: 'IntradayOdd' } });
    const split = () => stockPlan({ shares: 1500 });
    const lotRefusal = () => refusal('1', { quantity: 1 });
    const wrapped = (cause: unknown) => new Error('整張分單已送出，零股分單…', { cause });
    const REJECTED = Object.assign(new Error('庫存不足'), { mutationNotStarted: true, brokerRejected: true });
    const UNSENT = Object.assign(new Error('持倉不夠'), { mutationNotStarted: true });
    /** 整張有回應，零股那筆失敗；tried：零股那筆通過了最後檢查 */
    function lotOnly(error: unknown, tried = true) {
        const watch = watchClose(split())!;
        watch.sending();
        setState({ trades: [lot()] });
        watch.sent([lot()]);
        if (tried) watch.sending();
        watch.done(error);
    }
    beforeEach(() => readsAs([held(1500)]));

    it.each([
        ['換了伺服器，零股沒有送', new Error('伺服器已切換；整張分單已送出，零股分單未送出'), false, '零股 500 股沒有送出'],
        ['最後檢查擋下零股', wrapped(UNSENT), false, '零股 500 股沒有送出'],
        ['送出前一刻被擋', wrapped(UNSENT), true, '零股 500 股沒有送出'],
        ['零股當下就被券商拒絕', wrapped(REJECTED), true, '零股 500 股也沒有成功'],
    ])('%s：整張被退回時說部位還在，零股另外寫明，券商的原因只算整張', async (_n, error, tried, text) => {
        lotOnly(error, tried);
        await flush(3_000);
        expect(h.notify).not.toHaveBeenCalled();
        const show = vi.fn();
        expect(claimOrderNotice(lotRefusal(), show)).toBe(true);
        publish({ trades: [lot({ status: REFUSED })] });
        await flush();
        expect(show).not.toHaveBeenCalled();
        expect(said()).toEqual([['平倉沒有成功，部位還在', expect.stringContaining(text)]]);
        expect(said()[0]![1]).toMatch(/^台積電 2330 賣出 1 張：券商回覆「集保庫存不足 3 張」。零股/);
        publish();
        await flush(60_000);
        expect(said()).toHaveLength(1);
    });
    it('零股沒送出，持倉只剩整張的數量：不說整個部位還在', async () => {
        lotOnly(wrapped(UNSENT));
        readsAs([held(1000)]);
        claimOrderNotice(lotRefusal(), vi.fn());
        await flush();
        expect(said()).toEqual([['平倉沒有成功', expect.stringMatching(/零股 500 股沒有送出。請看持倉確認。$/)]]);
    });
    it.each([[1000, '這部分的部位還在。零股 500 股的結果不明，請看委託確認。'], [500, '零股 500 股的結果不明，請看委託與持倉確認。']])('零股結果不明，持倉剩 %i 股：只說這一部分，不說整筆沒有成功', async (left, tail) => {
        lotOnly(wrapped(new Error('連線中斷')));
        readsAs([held(left)]);
        claimOrderNotice(lotRefusal(), vi.fn());
        await flush();
        expect(said()).toEqual([['有一部分平倉沒有成功', expect.stringContaining(tail)]]);
    });
    it('整張先被退回、零股還沒回應：等零股有結果再說一則；一般通知不跳', async () => {
        const watch = watchClose(split())!;
        const show = vi.fn();
        watch.sending();
        // 比整張的回應還早到
        claimOrderNotice(lotRefusal(), show);
        setState({ trades: [lot({ status: REFUSED })] });
        watch.sent([lot()]);
        watch.sending();
        publish();
        await flush(5_000);
        expect(h.notify).not.toHaveBeenCalled();
        setState({ trades: [lot({ status: REFUSED }), oddRow()] });
        watch.sent([oddRow()]);
        watch.done();
        await flush();
        expect(show).not.toHaveBeenCalled();
        expect(said()).toEqual([['有一部分平倉沒有成功', expect.not.stringContaining('零股')]]);
        // 零股之後也被退回：另一次被退回，另一則
        claimOrderNotice(refusal('2'), show);
        await flush(1);
        expect(said()).toHaveLength(2);
        expect(show).not.toHaveBeenCalled();
    });
    it('零股一直沒有回應：等到上限就先說，當成結果不明', async () => {
        const watch = watchClose(split())!;
        watch.sending();
        claimOrderNotice(lotRefusal(), vi.fn());
        setState({ trades: [lot()] });
        watch.sent([lot()]);
        watch.sending();
        await flush(CLOSE_REST_WAIT_MS - 1);
        expect(h.notify).not.toHaveBeenCalled();
        await flush(1);
        expect(said()).toEqual([['有一部分平倉沒有成功', expect.stringContaining('零股 500 股的結果不明')]]);
        watch.done(wrapped(new Error('逾時')));
        await flush();
        expect(said()).toHaveLength(1);
    });
    it('零股送出途中頁面被丟掉：重新開啟後當成結果不明，不說整筆沒有成功', async () => {
        const watch = watchClose(split())!;
        watch.sending();
        watch.sent([lot()]);
        watch.sending();
        stop();
        resetCloseRefusalForTest();
        expect(store.get(CLOSES_KEY)).not.toMatch(/1234567|9A95|2330/);
        stop = startCloseRefusals();
        publish({ trades: [lot({ status: REFUSED })] });
        await flush();
        expect(said()).toEqual([['有一部分平倉沒有成功', expect.stringContaining('零股 500 股的結果不明')]]);
    });
    it('兩筆都有回應：不留下「結果不明」', async () => {
        const watch = watchClose(split())!;
        watch.sending();
        setState({ trades: [lot(), oddRow()] });
        watch.sent([lot()]);
        watch.sending();
        watch.sent([oddRow()]);
        watch.done();
        expect(store.get(CLOSES_KEY)).not.toContain('rest');
        claimOrderNotice(lotRefusal(), vi.fn());
        claimOrderNotice(refusal('2'), vi.fn());
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
    });
    it('整張已被退回、還沒說就換了模式：照樣說一則，不拿另一個環境的持倉判斷', async () => {
        const watch = watchClose(split())!;
        watch.sending();
        setState({ trades: [lot()] });
        watch.sent([lot()]);
        const show = vi.fn();
        claimOrderNotice(lotRefusal(), show);
        setState({ ordersSnapshotEnv: 'local|simulation' });
        watch.done(new Error('確認後伺服器或模式已變更'));
        await flush();
        expect(show).not.toHaveBeenCalled();
        expect(said()).toEqual([['平倉沒有成功', expect.stringMatching(/零股 500 股沒有送出。請看持倉確認。$/)]]);
    });
    it('整張的回應沒有編號：零股被退回照一般通知，不說成整筆', async () => {
        const watch = watchClose(split())!;
        watch.sending();
        watch.sent([row('')]);
        watch.sending();
        watch.sent([oddRow()]);
        watch.done();
        expect(claimOrderNotice(refusal('2'), vi.fn())).toBe(false);
    });
});

describe('不歸這裡說明的', () => {
    it('現股回補、選擇權：沿用一般通知', () => {
        expect(watchClose(stockPlan({ action: 'Buy' }))).toBeNull();
        expect(watchClose(futPlan({ contract: { ...txf, security_type: 'OPT' } }))).toBeNull();
    });
    it('一般下單的被拒、結果不明、刪單被拒、成交：照常顯示', async () => {
        sent([row('1')]);
        expect(claimOrderNotice(refusal('2'), vi.fn())).toBe(false);
        expect(claimOrderNotice(refusal('1', { opCode: '74010', opMsg: '處理中, 請再確認委託狀態' }), vi.fn())).toBe(false);
        expect(claimOrderNotice(refusal('1', { opType: 'Cancel' }), vi.fn())).toBe(false);
        expect(claimOrderNotice({ kind: 'deal', market: 'stock', tradeId: '1' } as unknown as OrderEventReport, vi.fn())).toBe(false);
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
    });
    it('隔天重複使用的委託編號：不當成這次平倉', async () => {
        sent([row('1')]);
        await flush(CLOSE_TRACK_MS - 60_000);
        publish({ trades: [row('1', { status: REFUSED, placed: Date.now() })] });
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
        await flush(60_000);
        expect(claimOrderNotice(refusal('1'), vi.fn())).toBe(false);
    });
});

describe('離開期間被退回', () => {
    it('在背景收到：先不說，回到畫面、同步完成後重讀持倉再說一次', async () => {
        sent([row('1')]);
        setVisible('hidden');
        expect(claimOrderNotice(refusal('1'), vi.fn())).toBe(true);
        await flush(60_000);
        expect(h.read).not.toHaveBeenCalled();
        resyncOnReturn();
        setVisible('visible');
        await flush(CLOSE_SYNC_WAIT_MS - 1);
        expect(h.read).not.toHaveBeenCalled();
        expect(h.notify).not.toHaveBeenCalled();
        h.gate = 'ready';
        h.gates.forEach(l => l());
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
    });

    it('讀到一半離開又回來：那次讀到的不用，等同步完成再讀再說', async () => {
        sent([row('1')]);
        let cut!: () => void;
        h.read.mockImplementationOnce(() => new Promise<undefined>(resolve => { cut = () => resolve(undefined); }));
        claimOrderNotice(refusal('1'), vi.fn());
        await flush();
        expect(h.read).toHaveBeenCalledTimes(1);
        resyncOnReturn();
        setVisible('hidden');
        setVisible('visible');
        cut();
        await flush(5_000);
        expect(h.notify).not.toHaveBeenCalled();
        expect(h.read).toHaveBeenCalledTimes(1);
        h.gate = 'ready';
        h.gates.forEach(l => l());
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
    });

    it('讀持倉的途中又切到背景：不當成說過，回來再讀再說', async () => {
        sent([row('1')]);
        let done!: () => void;
        h.read.mockImplementationOnce(() => new Promise<undefined>(resolve => { done = () => resolve(undefined); }));
        claimOrderNotice(refusal('1'), vi.fn());
        await flush();
        setVisible('hidden');
        done();
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
        setVisible('visible');
        await flush();
        expect(said()).toHaveLength(1);
    });

    it('頁面被系統丟掉、回報漏收：重新開啟後從委託清單得知，照樣說一次；離開期間的整理不重複列', async () => {
        const before = awayBaseline({ trades: [row('1')], ordersSnapshotEnv: 'local|production' }, [STOCK], T0)!;
        sent([row('1')]);
        const raw = store.get(CLOSES_KEY)!;
        expect(raw).not.toMatch(/1234567|9A95|2330/);
        stop();
        resetCloseRefusalForTest();
        setState({ trades: [] });
        await flush(600_000);
        stop = startCloseRefusals();
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
        const refused = row('1', { status: REFUSED });
        publish({ trades: [refused] });
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
        expect(awayItems(before, [refused], Date.now())).toHaveLength(1);
        expect(awayItems(before, [refused], Date.now(), [], [], closeRefusalTells)).toEqual([]);
        // 再開一次不重說
        stop();
        resetCloseRefusalForTest();
        stop = startCloseRefusals();
        publish();
        await flush();
        expect(said()).toHaveLength(1);
    });

    it('只從委託清單得知、讀持倉的途中那一列不見：不當成說過，再看到時才說一次', async () => {
        sent([row('1')]);
        const refused = row('1', { status: REFUSED });
        h.read.mockImplementationOnce(async () => { setState({ trades: [] }); });
        publish({ trades: [refused] });
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
        const reads = h.read.mock.calls.length;
        await flush(60_000);
        expect(h.read).toHaveBeenCalledTimes(reads);
        publish({ trades: [refused] });
        await flush();
        expect(said().map(s => s[0])).toEqual(['平倉沒有成功，部位還在']);
        publish();
        await flush();
        expect(said()).toHaveLength(1);
    });

    it('換到另一個環境：不拿這裡的委託清單判斷', async () => {
        sent([row('1')]);
        publish({ trades: [row('1', { status: REFUSED })], ordersSnapshotEnv: 'local|simulation' });
        await flush();
        expect(h.notify).not.toHaveBeenCalled();
    });
});
