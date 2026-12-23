import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { DispatchOutcome, OrderProgress } from './model';
import { emptyProgress, mergeProgress } from './progress';
import { ACCOUNT, at, leaf, NEXT_DAY, World } from './test-kit';

const stop = () => leaf('price', { mode: 'touchLte', price: 95 });
const fail = (status: 'refused' | 'notSent' | 'unknown'): DispatchOutcome => ({ status, code: 'x', message: '', ref: null });

/** 已送出（dispatchStarted）的一筆出場或進場 */
function sent(quantity = 1, entry = false): { w: World; id: string; key: string; tag: string } {
    const w = new World();
    const id = entry ? w.armEntry([stop()], { quantity }) : w.arm([stop()], { quantity });
    w.trade(95);
    const key = w.send(id);
    return { w, id, key, tag: w.intents(id)[0]!.tag! };
}
const intent = (w: World, key: string) => w.state.engine.intents[key]!;

function permutations<T>(xs: T[]): T[][] {
    return xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(r => [x, ...r]));
}

describe('委託累計狀態的合併', () => {
    it('任何順序結果相同，成交刪單只增不減，終結不可改回', () => {
        const f = (quantity: number) => ({ quantity, price: 95, at: 1 });
        const parts: Partial<OrderProgress>[] = [
            { filled: 2 }, { fills: { a: f(1) } }, { fills: { b: f(1) } }, { cancelled: 3, terminal: true, terminalKind: 'cancelled' },
            { filled: 1, cancelled: 0 }, { terminal: true, terminalKind: 'expired', reserved: true },
        ];
        const results = permutations(parts).map(order => order.reduce<OrderProgress>((s, p) => mergeProgress(s, p, 5), emptyProgress()));
        for (const r of results) expect(r).toEqual({ filled: 2, cancelled: 3, fills: { a: f(1), b: f(1) }, terminal: true, terminalKind: 'cancelled', reserved: true });
    });

    it('全部成交，或成交加刪單達到全量，就是終結', () => {
        expect(mergeProgress(emptyProgress(), { filled: 3 }, 3)).toMatchObject({ terminal: true, terminalKind: 'filled' });
        expect(mergeProgress(emptyProgress(), { filled: 1, cancelled: 2 }, 3)).toMatchObject({ terminal: true, terminalKind: 'cancelled' });
        expect(mergeProgress(emptyProgress(), { filled: 1, cancelled: 1 }, 3).terminal).toBe(false);
    });
});

describe('送出結果', () => {
    it('出場被拒或未送出：需要確認，不自動重試；進場直接結束', () => {
        for (const [status, reason] of [['refused', 'exitRefused'], ['notSent', 'exitNotSent']] as const) {
            const exit = sent();
            exit.w.result(exit.key, fail(status));
            expect(exit.w.plan(exit.id)).toMatchObject({ status: 'needsConfirm', reason });
            exit.w.trade(90);
            expect(exit.w.intents(exit.id)).toHaveLength(1);
            const entry = sent(1, true);
            entry.w.result(entry.key, fail(status));
            expect(entry.w.plan(entry.id)).toMatchObject({ status: 'done', result: status });
        }
    });

    it('結果不明：停在已觸發，不重送，不可再確認', () => {
        const { w, id, key } = sent();
        const effects = w.result(key, fail('unknown'));
        expect(effects).toContainEqual({ type: 'reconcile', intentKeys: [key] });
        expect(w.plan(id).status).toBe('firing');
        w.trade(80);
        w.command({ op: 'confirm', planId: id });
        expect(w.prepare(id)).toEqual([]);
        expect(w.start(key).ok).toBe(false);
        expect(w.intents(id)).toHaveLength(1);
        expect(w.state.engine.reservations[key]).toMatchObject({ requested: 1000, released: false, matched: false });
    });

    it('確認重送：新的 attempt，只送還沒成交的部分', () => {
        const { w, id, key } = sent(3);
        w.accept(key, 'o1');
        w.deal('o1', 1, 's1');
        w.report({ eventId: null, instanceId: 'i1', accountKey: ACCOUNT.key, kind: 'refused', tag: null, ref: w.ref('o1'), fill: null });
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitRefused' });
        w.now += 3000;
        w.positions(9000);
        expect(w.confirm(id)).toEqual([`${id}#2#0`]);
        expect(intent(w, `${id}#2#0`).order.quantity).toBe(2);
        expect(w.start(`${id}#2#0`).ok).toBe(true);
        w.accept(`${id}#2#0`, 'o2');
        w.deal('o2', 2, 's2');
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        w.expectReplayEqual();
    });

    it('連續 3 筆被拒或 2 筆不明：只停止進場；恢復全部後解除', () => {
        for (const [status, n] of [['refused', 3], ['unknown', 2]] as const) {
            const w = new World();
            for (let i = 0; i < n; i++) {
                expect(w.state.engine.entryStopped.on).toBe(false);
                const id = w.armEntry([stop()]);
                w.trade(95);
                w.result(w.send(id), fail(status));
                w.now += 61_000;
                w.trade(100);
            }
            expect(w.state.engine.entryStopped).toEqual({ on: true, reason: 'entryStopped' });
            const entry = w.armEntry([stop()]);
            const exit = w.arm([stop()]);
            w.trade(95);
            expect(w.prepare(entry)).toEqual([]);
            expect(w.plan(entry)).toMatchObject({ status: 'needsConfirm', reason: 'entryStopped' });
            expect(core.buildOffer(w.state, entry, w.ctx())).toMatchObject({ ok: false, code: 'BAD_STATE' });
            expect(w.prepare(exit)).toHaveLength(1);
            w.command({ op: 'resumeAll', reason: 'userPaused' });
            expect(w.state.engine.entryStopped.on).toBe(false);
            w.expectReplayEqual();
        }
    });

    it('預約單：立即提醒並標示', () => {
        const { w, id, key } = sent();
        w.result(key, { status: 'accepted', ref: w.ref('o1'), reserved: true, instanceId: 'i1' });
        expect(intent(w, key).progress.reserved).toBe(true);
        expect(w.journal.some(r => r.body.t === 'note' && r.body.planId === id && r.body.reason === 'reservedOrder')).toBe(true);
    });

    it('回應期間 instance 改變：全部暫停', () => {
        const { w, key } = sent();
        w.result(key, { status: 'accepted', ref: { ...w.ref('o1'), instanceId: 'i2' }, reserved: false, instanceId: 'i2' });
        expect(w.state.engine.pausedAll).toMatchObject({ on: true, reason: 'instanceChanged' });
    });

    it('還沒送出的 intent 不接受「已接受」的回應', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        const [key] = w.prepare(id);
        w.accept(key!);
        expect(intent(w, key!).dispatch).toBe('prepared');
    });
});

describe('回報', () => {
    it('標記相符的回報先於回應：直接視為已接受，之後的回應只補欄位', () => {
        const { w, id, key, tag } = sent(2);
        w.deal('o1', 1, 's1', tag);
        expect(intent(w, key)).toMatchObject({ dispatch: 'accepted', progress: { filled: 1 }, ref: { ordno: 'o1' } });
        w.result(key, { status: 'accepted', ref: { ...w.ref('o1'), seqno: 'q1' }, reserved: false, instanceId: 'i1' });
        expect(intent(w, key)).toMatchObject({ dispatch: 'accepted', progress: { filled: 1 }, ref: { ordno: 'o1', seqno: 'q1' } });
        // 重複的成交不重複計
        w.deal('o1', 1, 's1', tag);
        w.deal('o1', 1, 's2');
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        w.expectReplayEqual();
    });

    it('早到的回報之後才收到不明或拒絕：以已存在的委託為準，不重送', () => {
        for (const status of ['unknown', 'refused', 'notSent'] as const) {
            const { w, id, key, tag } = sent(2);
            w.deal('o1', 1, 's1', tag);
            expect(w.result(key, fail(status))).toContainEqual({ type: 'reconcile', intentKeys: [key] });
            expect(intent(w, key).dispatch).toBe('accepted');
            expect(w.plan(id).status).toBe('firing');
        }
    });

    it('成交先到、沒有標記也不知道編號：暫存，回應補上編號後才計入', () => {
        const { w, key } = sent(2);
        w.deal('o1', 1, 's1');
        expect(intent(w, key)).toMatchObject({ dispatch: 'dispatchStarted', progress: { filled: 0 } });
        w.accept(key, 'o1');
        expect(intent(w, key).progress.filled).toBe(1);
    });

    it('其他帳戶、其他標記、其他委託的回報不採用', () => {
        const { w, key, tag } = sent(2);
        w.report({ eventId: null, instanceId: 'i1', accountKey: 'other', kind: 'deal', tag, ref: w.ref('o9'), fill: { exchangeSeq: '1', quantity: 1, price: 1, at: 1 } });
        w.deal('o9', 1, 's9', 'czzzzz');
        w.accept(key, 'o1');
        w.deal('o9', 1, 's9');
        expect(intent(w, key).progress.filled).toBe(0);
    });

    it('接受後才被拒絕：出場轉需要確認', () => {
        const { w, id, key, tag } = sent();
        w.accept(key, 'o1');
        w.report({ eventId: null, instanceId: 'i1', accountKey: ACCOUNT.key, kind: 'refused', tag, ref: w.ref('o1'), fill: null });
        expect(intent(w, key).progress).toMatchObject({ terminal: true, terminalKind: 'refusedLater' });
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitRefused' });
    });

    it('刪單後才到的成交仍然計入', () => {
        const { w, id, key, tag } = sent(3);
        w.accept(key, 'o1');
        w.report({ eventId: null, instanceId: 'i1', accountKey: ACCOUNT.key, kind: 'cancel', tag, ref: w.ref('o1'), fill: null });
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitUnfilled' });
        w.deal('o1', 1, 's1', tag);
        expect(intent(w, key).progress).toMatchObject({ filled: 1, terminalKind: 'cancelled' });
        w.expectReplayEqual();
    });
});

describe('委託清單對帳', () => {
    const unknown = (quantity = 1) => {
        const s = sent(quantity);
        s.w.result(s.key, fail('unknown'));
        return s;
    };

    it('標記唯一相符：接上，已終結就直接結案', () => {
        const { w, id, key, tag } = unknown(2);
        w.orderList([w.row({ tag, quantity: 2, filled: 2, terminal: true, ordno: 'o1' })]);
        expect(intent(w, key)).toMatchObject({ dispatch: 'accepted', ref: { ordno: 'o1' } });
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        w.expectReplayEqual();
    });

    it('清單沒有這筆：維持不明，不判定未送出', () => {
        const { w, id, key } = unknown();
        w.orderList([]);
        w.step({ type: 'orderList', now: w.now, instanceId: 'i1', refreshed: true, rows: [] });
        expect(intent(w, key).dispatch).toBe('unknown');
        expect(w.plan(id).status).toBe('firing');
    });

    it('標記重複、商品帳戶方向單位不符：不接', () => {
        const { w, key, tag } = unknown();
        w.orderList([w.row({ tag, ordno: 'a' }), w.row({ tag, ordno: 'b' })]);
        for (const bad of [{ code: '2002' }, { side: 'Buy' as const }, { accountKey: 'z' }, { lot: 'IntradayOdd' as const }]) w.orderList([w.row({ tag, ...bad })]);
        expect(intent(w, key).dispatch).toBe('unknown');
    });

    it('內容相同但沒有標記：只列候選，由使用者指定', () => {
        const w = new World();
        const before = w.row({ ordno: 'old' });
        w.orderList([before]);
        const id = w.arm([stop()]);
        w.trade(95);
        const key = w.send(id);
        w.result(key, fail('unknown'));
        const mine = w.row({ ordno: 'new' });
        w.orderList([before, mine, w.row({ ordno: 'tagged', tag: 'cother' }), w.row({ ordno: 'price', price: 91 }), w.row({ ordno: 'qty', quantity: 2 })]);
        expect(intent(w, key).dispatch).toBe('unknown');
        expect(core.candidates(w.state, id).map(r => r.ref.ordno)).toEqual(['new']);
        w.command({ op: 'resolve', intentKey: key, decision: { result: 'found', tradeId: 't-old' } });
        expect(intent(w, key).dispatch).toBe('unknown');
        w.command({ op: 'resolve', intentKey: key, decision: { result: 'found', tradeId: 't-new' } });
        expect(intent(w, key)).toMatchObject({ dispatch: 'accepted', ref: { ordno: 'new' } });
        // 指定後，之後的清單以編號更新
        w.orderList([before, { ...mine, filled: 1, terminal: true }]);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
        w.expectReplayEqual();
    });

    it('使用者結案為沒有送出：釋放保留，之後找到就更正、提醒，當日收盤後不再監看', () => {
        const { w, id, key, tag } = unknown();
        w.command({ op: 'resolve', intentKey: key, decision: { result: 'notSent' } });
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'closedUnknown' });
        expect(intent(w, key)).toMatchObject({ dispatch: 'closedNotSent', watchTagUntil: at('13:30') });
        expect(w.state.engine.reservations[key]!.released).toBe(true);
        w.now += 1000;
        w.orderList([w.row({ tag })]);
        expect(intent(w, key).dispatch).toBe('accepted');
        expect(w.state.engine.reservations[key]).toMatchObject({ released: false, matched: true, listRemaining: 1000 });
        expect(w.journal.some(r => r.body.t === 'alert' && r.body.reason === 'lateOrderFound')).toBe(true);
        w.expectReplayEqual();

        const late = unknown();
        late.w.command({ op: 'resolve', intentKey: late.key, decision: { result: 'notSent' } });
        late.w.now = at('13:31');
        late.w.orderList([late.w.row({ tag: late.tag })]);
        expect(intent(late.w, late.key).dispatch).toBe('closedNotSent');
    });

    it('判定未送出後找到委託：收回需要確認，不讓使用者重送一次', () => {
        const { w, id, key, tag } = sent();
        w.result(key, fail('notSent'));
        const confirmed = w.offer(id);
        w.command({ op: 'confirm', planId: id });
        const keys = w.prepare(id, { confirmed, orders: [w.row({ tag })] });
        expect(keys).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'firing', reason: 'lateOrderFound' });
        expect(w.intents(id)).toHaveLength(1);
        w.expectReplayEqual();
    });

    it('換 instance 後：舊 trade_id 失效，以標記或 ordno 接回新的編號', () => {
        const { w, key, tag } = sent(2);
        w.accept(key, 'o1');
        w.instanceId = 'i2';
        w.sendGates({ instanceId: 'i2' });
        w.step({ type: 'orderList', now: w.now, instanceId: 'i1', refreshed: false, rows: [w.row({ tag, filled: 1 })] });
        expect(intent(w, key).progress.filled).toBe(0);
        w.orderList([w.row({ tag, quantity: 2, ref: { ...w.ref('o1'), tradeId: 'new-id' } })]);
        expect(intent(w, key).ref).toMatchObject({ tradeId: 'new-id', instanceId: 'i2', ordno: 'o1' });
        // 別筆委託重用了舊的 trade_id
        w.orderList([w.row({ quantity: 2, filled: 2, terminal: true, ref: { ...w.ref('o7'), tradeId: 't-o1' } })]);
        expect(intent(w, key).progress.filled).toBe(0);
    });

    it('當天 14:30 後仍沒有終結回報：結案；不明的留給使用者', () => {
        const a = sent(2);
        a.w.accept(a.key, 'o1');
        a.w.deal('o1', 1, 's1');
        a.w.goto(at('14:35'));
        expect(a.w.plan(a.id)).toMatchObject({ status: 'needsConfirm', reason: 'unknownOutcome' });
        const b = unknown();
        b.w.goto(at('14:30'));
        b.w.goto(at('09:30', NEXT_DAY));
        expect(b.w.plan(b.id).status).toBe('firing');
        expect(intent(b.w, b.key).dispatch).toBe('unknown');
    });
});

describe('刪單', () => {
    const cancels = (w: World) => Object.values(w.state.engine.cancels).map(c => c.status);
    const cancelled = (tag: string, w: World) => w.report({ eventId: null, instanceId: 'i1', accountKey: ACCOUNT.key, kind: 'cancel', tag, ref: w.ref('o1'), fill: null });
    const progress = (w: World, status: 'dispatchStarted' | 'accepted' | 'refused' | 'notSent' | 'unknown', n = 1) =>
        w.step({ type: 'cancelProgress', now: w.now, cancelKey: Object.keys(w.state.engine.cancels)[n - 1]!, status });

    it('只能刪已對上、目前 instance、未終結的委託', () => {
        const { w, key } = sent(2);
        const ask = () => w.command({ op: 'cancelOrder', intentKey: key }).filter(e => e.type === 'cancelOrder');
        expect(ask()).toEqual([]); // 還沒有結果
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        expect(ask()).toEqual([]);
        w.accept(key, 'o1');
        w.sendGates({ instanceId: 'i2' });
        expect(ask()).toEqual([]);
        w.sendGates({ instanceId: 'i1', safeMode: true });
        expect(ask()).toEqual([]);
        // instance 改變已全部暫停，仍然可以刪單
        w.sendGates({ safeMode: false });
        expect(w.state.engine.pausedAll.on).toBe(true);
        expect(ask()).toHaveLength(1);
        expect(w.command({ op: 'cancelOrder', intentKey: '不存在' })).toEqual([]);
        const done = sent();
        done.w.accept(done.key, 'o1');
        done.w.deal('o1', 1, 's1');
        expect(done.w.command({ op: 'cancelOrder', intentKey: done.key })).toEqual([]);
    });

    it('先落盤才要求刪單；同時只有一筆進行中；確認只由回報證明', () => {
        const { w, key, tag } = sent(2);
        w.accept(key, 'o1');
        const effects = w.command({ op: 'cancelOrder', intentKey: key });
        expect(effects.map(e => e.type)).toEqual(['journal', 'cancelOrder']);
        expect(cancels(w)).toEqual(['prepared']);
        for (const status of ['dispatchStarted', 'accepted'] as const) {
            expect(w.command({ op: 'cancelOrder', intentKey: key })).toEqual([]);
            progress(w, status);
            expect(cancels(w)).toEqual([status]);
        }
        expect(w.command({ op: 'cancelOrder', intentKey: key })).toEqual([]);
        progress(w, 'refused'); // 已接受後的舊回應不採用
        expect(cancels(w)).toEqual(['accepted']);
        expect(intent(w, key).progress.terminal).toBe(false);
        cancelled(tag, w);
        expect(cancels(w)).toEqual(['confirmed']);
        w.expectReplayEqual();
    });

    it('委託清單也能證明；回報比回應早到時不退回', () => {
        const { w, key, tag } = sent(2);
        w.accept(key, 'o1');
        w.command({ op: 'cancelOrder', intentKey: key });
        progress(w, 'dispatchStarted');
        w.orderList([w.row({ tag, quantity: 2, cancelled: 2, terminal: true, ordno: 'o1' })]);
        expect(cancels(w)).toEqual(['confirmed']);
        expect(progress(w, 'unknown')).toEqual([]);
        expect(cancels(w)).toEqual(['confirmed']);
    });

    it('送出前委託已終結或換了 instance：不送刪單', () => {
        for (const how of ['filled', 'instance'] as const) {
            const { w, key } = sent();
            w.accept(key, 'o1');
            w.command({ op: 'cancelOrder', intentKey: key });
            if (how === 'filled') w.deal('o1', 1, 's1');
            else w.sendGates({ instanceId: 'i2' });
            progress(w, 'dispatchStarted');
            expect(cancels(w)).toEqual(['notSent']);
            w.expectReplayEqual();
        }
    });

    it('被拒絕、沒有送出、不明之後可以再刪一次；不明會要求對帳', () => {
        const { w, key } = sent();
        w.accept(key, 'o1');
        (['refused', 'notSent', 'unknown'] as const).forEach((status, i) => {
            expect(w.command({ op: 'cancelOrder', intentKey: key }).some(e => e.type === 'cancelOrder')).toBe(true);
            progress(w, 'dispatchStarted', i + 1);
            const effects = progress(w, status, i + 1);
            expect(effects.some(e => e.type === 'reconcile')).toBe(status === 'unknown');
        });
        expect(w.command({ op: 'cancelOrder', intentKey: key }).some(e => e.type === 'cancelOrder')).toBe(true);
        expect(cancels(w)).toEqual(['refused', 'notSent', 'unknown', 'prepared']);
        w.expectReplayEqual();
    });

    it('收盤後推定失效：不當成刪單成功', () => {
        const { w, key } = sent();
        w.accept(key, 'o1');
        w.command({ op: 'cancelOrder', intentKey: key });
        progress(w, 'dispatchStarted');
        progress(w, 'accepted');
        w.goto(at('14:36'));
        expect(intent(w, key).progress).toMatchObject({ terminal: true, terminalKind: 'expired' });
        expect(cancels(w)).toEqual(['accepted']);
    });

    it('重啟：prepared 視為沒有送出，送出中的視為不明，之後由清單證明', () => {
        const { w, key, tag } = sent(2);
        w.accept(key, 'o1');
        w.command({ op: 'cancelOrder', intentKey: key });
        w.restart();
        expect(cancels(w)).toEqual(['notSent']);
        w.orderList([w.row({ tag, quantity: 2, ordno: 'o1' })]);
        w.command({ op: 'cancelOrder', intentKey: key });
        progress(w, 'dispatchStarted', 2);
        w.restart();
        expect(cancels(w)).toEqual(['notSent', 'unknown']);
        w.orderList([w.row({ tag, quantity: 2, cancelled: 2, terminal: true, ordno: 'o1' })]);
        expect(cancels(w)).toEqual(['notSent', 'confirmed']);
        w.expectReplayEqual();
    });
});
