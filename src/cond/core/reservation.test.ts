import { POSITION_WAIT_MS } from './dispatch';
import { describe, expect, it } from 'vitest';
import { core } from './index';
import { at, leaf, NEXT_DAY, POSITION, World } from './test-kit';

const stop = (price = 95) => leaf('price', { mode: 'touchLte', price });
const avail = (w: World) => core.closable(w.state, POSITION, w.now);

/** 庫存 held 股，兩個各賣 qty 張的出場條件同時觸發；第一個已送出 */
function two(held: number, qty: number | 'allClosable') {
    const w = new World();
    w.positions(held);
    const a = w.arm([stop()], { quantity: qty });
    const b = w.arm([stop()], { quantity: qty });
    w.trade(95);
    const key = w.send(a);
    return { w, a, b, key };
}

describe('保留帳', () => {
    it('多個出場條件同時觸發：第二個只能用剩下的，合計不超過庫存', () => {
        const { w, b } = two(5000, 3);
        const [k2] = w.prepare(b);
        expect(w.state.engine.intents[k2!]!.order.quantity).toBe(2);
        expect(w.plan(b).reason).toBe('reducedQuantity');
        expect(avail(w)).toMatchObject({ held: 5000, engineReserved: 5000, available: 0 });
    });

    it('庫存為 0：結束並說明', () => {
        const w = new World();
        w.positions(1000);
        const id = w.arm([stop()]);
        w.positions(0);
        w.trade(95);
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'none', reason: 'noPosition' });
        w.expectReplayEqual();
    });

    it('庫存被引擎的另一筆賣單占滿：需要確認，不可結束', () => {
        const { w, b } = two(3000, 'allClosable');
        expect(w.prepare(b)).toEqual([]);
        expect(w.plan(b)).toMatchObject({ status: 'needsConfirm', reason: 'positionOccupied' });
        w.expectReplayEqual();
    });

    it('庫存被手動賣單占滿：不能報價並說明原因；刪掉手動賣單後可確認送出', () => {
        const w = new World();
        w.positions(2500);
        const id = w.arm([stop()], { quantity: 2 });
        w.orderList([w.row({ quantity: 2, ordno: 'm1' })]);
        w.trade(95);
        // 可賣 500 股，不足一張
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'positionOccupied' });
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, code: 'INSUFFICIENT_POSITION', message: expect.stringContaining('其他賣單') });
        w.now += 1000;
        w.orderList([w.row({ quantity: 2, ordno: 'm1', cancelled: 2, terminal: true })]);
        w.positions(2500);
        const [key] = w.confirm(id);
        expect(w.state.engine.intents[key!]!.order.quantity).toBe(2);
    });

    it('只剩零股：部位還在，不可結束', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.positions(500);
        w.trade(95);
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitNotSent' });
    });

    it('不明的委託保留全量', () => {
        const { w, b, key } = two(3000, 3);
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        w.now += 10_000;
        expect(avail(w).available).toBe(0);
        expect(w.prepare(b)).toEqual([]);
        expect(w.plan(b)).toMatchObject({ status: 'needsConfirm', reason: 'positionOccupied' });
    });

    it('已對上：同一筆委託在清單與保留帳只算一次', () => {
        const { w, key } = two(5000, 3);
        const tag = w.state.engine.intents[key]!.tag;
        w.orderList([w.row({ tag, quantity: 3, ordno: 'o1' })]);
        expect(avail(w)).toMatchObject({ otherWorking: 0, engineReserved: 3000, available: 2000 });
    });

    it('成交後拿到舊庫存：繼續保留，直到成交 1 秒後才開始查詢的快照', () => {
        const { w, key } = two(5000, 3);
        w.accept(key, 'o1');
        const dealt = w.now;
        w.deal('o1', 3, 's1');
        w.now += 500;
        w.positions(5000);
        expect(avail(w).available).toBe(2000);
        // 時間雖已過，但查詢開始得太早
        w.now += 5000;
        w.positions(5000, dealt + 1000);
        expect(avail(w).available).toBe(2000);
        w.positions(2000, dealt + 1001);
        expect(avail(w)).toMatchObject({ engineReserved: 0, available: 2000 });
        expect(w.state.engine.reservations[key]!.released).toBe(true);
        w.expectReplayEqual();
    });

    it('較舊的快照不會蓋掉較新的', () => {
        const w = new World();
        w.positions(2000, w.now);
        w.positions(5000, w.now - 100);
        expect(avail(w).held).toBe(2000);
    });

    it('刪單但沒有說明刪了多少：等新快照證明後才釋放', () => {
        const { w, key } = two(3000, 3);
        const tag = w.state.engine.intents[key]!.tag;
        w.accept(key, 'o1');
        w.report({ eventId: null, instanceId: 'i1', accountKey: 'acc-1', kind: 'cancel', tag, ref: w.ref('o1'), fill: null });
        expect(avail(w).available).toBe(0);
        w.now += 2000;
        w.positions(3000);
        expect(avail(w).available).toBe(3000);
    });

    it('清單說明已全部刪除：立即釋放', () => {
        const { w, key } = two(3000, 3);
        const tag = w.state.engine.intents[key]!.tag;
        w.orderList([w.row({ tag, quantity: 3, cancelled: 3, terminal: true })]);
        expect(avail(w).available).toBe(3000);
    });

    it('其他來源的在途委託與剛成交的部分都扣除', () => {
        const w = new World();
        w.positions(10_000);
        const manual = w.row({ ordno: 'm1', quantity: 4 });
        w.orderList([manual, w.row({ ordno: 'm2', lot: 'IntradayOdd', quantity: 500 }), w.row({ ordno: 'm3', side: 'Buy', quantity: 9 }), w.row({ ordno: 'm4', accountKey: 'z', quantity: 9 })]);
        expect(avail(w)).toMatchObject({ otherWorking: 4500, available: 5500 });
        w.now += 1000;
        w.orderList([{ ...manual, filled: 4, terminal: true }]);
        expect(avail(w)).toMatchObject({ otherWorking: 4000, available: 6000 });
        w.now += 2000;
        w.positions(6000);
        expect(avail(w)).toMatchObject({ otherWorking: 0, available: 6000 });
    });

    it('送出前才出現的手動委託：以送出當下的清單為準', () => {
        const w = new World();
        w.positions(3000);
        const id = w.arm([stop()], { quantity: 3 });
        w.trade(95);
        const [key] = w.prepare(id, { orders: [w.row({ quantity: 2 })] });
        expect(w.state.engine.intents[key!]!.order.quantity).toBe(1);
    });

    it('啟動時清單已有手動賣出的成交、庫存可能更舊：要有較新的快照才送', () => {
        for (const [later, ok] of [[500, false], [1500, true]] as const) {
            const w = new World();
            w.orders = [w.row({ filled: 1, terminal: true })];
            const id = w.arm([stop()]);
            w.restart();
            const listed = w.now;
            w.now += 5000;
            w.trade(100);
            w.trade(95);
            expect(w.prepare(id, { positions: w.snapshot(9000, listed + later) }).length > 0).toBe(ok);
        }
    });

    it('零股不賣，並列出股數', () => {
        const w = new World();
        w.positions(2500);
        const id = w.arm([stop()], { quantity: 'allClosable' });
        w.trade(95);
        const [key] = w.prepare(id);
        expect(w.state.engine.intents[key!]!.order.quantity).toBe(2);
        expect(avail(w).oddShares).toBe(500);
    });

    it('觸發前讀到的 0 不可結束停損；觸發後才讀到 0 才結束', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.positions(0);
        w.now += 5_000;
        w.trade(95);
        expect(w.prepare(id, { positions: null })).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        w.now += 1_000;
        expect(w.prepare(id, { positions: w.snapshot(0) })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'done', reason: 'noPosition' });
    });

    it('庫存突然變 0 還沒確認：不可用較早的庫存送出，等不到就先問', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        expect(w.prepare(id, { positions: null, positionDoubtful: true })).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        w.now += POSITION_WAIT_MS;
        expect(w.prepare(id, { positions: null, positionDoubtful: true })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'positionUnknown' });
    });

    it('讀不到庫存：先問，不結束', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.state = { ...w.state, runtime: { ...w.state.runtime, positions: {} } };
        w.trade(95);
        expect(w.prepare(id, { positions: [] })).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        w.now += POSITION_WAIT_MS;
        expect(w.prepare(id, { positions: [] })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'positionUnknown' });
        expect(avail(w)).toMatchObject({ held: null, available: null });
    });

    it('只有前一天的庫存：不拿來決定賣出數量，先問；讀到當天的才送', () => {
        const w = new World();
        const old = w.now - 24 * 3600_000;
        w.state = { ...w.state, runtime: { ...w.state.runtime, positions: Object.fromEntries(Object.keys(w.state.runtime.positions).map(k => [k, w.snapshot(5000, old)[0]!])) } };
        const id = w.arm([stop()]);
        w.trade(95);
        expect(w.prepare(id, { positions: [] })).toEqual([]);
        w.now += POSITION_WAIT_MS;
        expect(w.prepare(id, { positions: [] })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'positionUnknown' });
        const fresh = new World();
        const ok = fresh.arm([stop()]);
        fresh.trade(95);
        expect(fresh.prepare(ok, { positions: [] })).toHaveLength(1);
        // 委託清單也一樣：前一天的清單看不到今天另外掛的賣單
        const list = new World();
        const last = list.arm([stop()]);
        list.state = { ...list.state, runtime: { ...list.state.runtime, orders: { rows: [], at: old } } };
        list.trade(95);
        expect(list.prepare(last, { orders: null })).toEqual([]);
        expect(list.plan(last)).toMatchObject({ status: 'needsConfirm', reason: 'ordersUnreadable' });
    });

    it('前一天的不明委託不會卡住隔天的可賣量，但仍要使用者結案', () => {
        const { w, key, a } = two(3000, 3);
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        w.now = at('09:10', NEXT_DAY);
        expect(avail(w).available).toBe(0);
        w.positions(3000);
        expect(avail(w).available).toBe(3000);
        expect(w.plan(a).status).toBe('firing');
    });

    it('重啟後保留帳由 journal 還原', () => {
        const { w, key } = two(5000, 3);
        w.accept(key, 'o1');
        w.deal('o1', 1, 's1');
        w.restart();
        expect(avail(w)).toMatchObject({ engineReserved: 3000, available: 2000 });
    });
});
