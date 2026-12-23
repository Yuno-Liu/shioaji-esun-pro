// 停損不可無聲失效：跨夜、讀取延遲、被拒、未成交、晚到的委託、測試模式。

import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { BrowserDigest, Plan, PlanInput, SendIntent } from './model';
import { ACCOUNT, at, DAY, ENTRY, leaf, NEXT_DAY, planInput, prepares, World } from './test-kit';
import { nextStockClose, stockDayEnd } from './time';

const DAY_AFTER = '2026-12-25';
const stop = (price = 95) => leaf('price', { mode: 'touchLte', price });
const long = { validity: { kind: 'date', date: '2026-12-31', session: 'day' } } as const;
const intent = (w: World, id: string): SendIntent => w.intents(id).at(-1)!;
const browser = (patch: Partial<BrowserDigest> = {}): BrowserDigest => ({
    clientId: `desktop-${'a'.repeat(32)}`, label: '', locked: false, entryBlocked: false, receivedAt: at('10:00'), leaseUntil: at('10:02'),
    exits: [{ id: 'x', source: 'trigger', env: 'simulation', accountKey: ACCOUNT.key, code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash' }], ...patch,
});

describe('跨夜的停損', () => {
    /** 當天收盤 100，並記下收盤價 */
    const evening = (w = new World(at('10:00')), all = [stop()], action = {}): { w: World; id: string } => {
        const id = w.arm(all, action, long);
        w.trade(100);
        w.goto(at('13:36'));
        expect(w.plan(id).lastClose).toEqual({ date: DAY, price: 100 });
        return { w, id };
    };
    const midnight = (w: World, day = NEXT_DAY) => {
        w.now = at('00:00', day);
        w.sendSession({ tradingDay: day, reference: null, limitUp: null, limitDown: null, tradedToday: false, phase: 'closed', referenceCheck: 'unknown' });
    };
    const updated = (w: World, hm: string, day = NEXT_DAY, reference = 100) => {
        w.now = at(hm, day);
        w.sendSession({ tradingDay: day, reference, limitUp: 110, limitDown: 90, referenceCheck: 'ok' });
    };
    const open = (w: World, price: number, hm = '09:00:05', day = NEXT_DAY) => {
        w.now = at(hm, day);
        w.sendSession({ phase: 'continuous', tradedToday: true });
        return w.trade(price);
    };

    it('午夜後合約還沒更新：維持監看；更新後開盤第一筆穿價直接送', () => {
        const { w, id } = evening();
        midnight(w);
        w.goto(at('08:30', NEXT_DAY));
        expect(w.plan(id).status).toBe('armed');
        updated(w, '08:45');
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(open(w, 94))).toEqual([id]);
        w.expectReplayEqual();
    });

    it('09:00 後仍讀不到參考價才停；盤中才讀到的先問', () => {
        const { w, id } = evening();
        midnight(w);
        w.goto(at('08:59:59', NEXT_DAY));
        expect(w.plan(id).status).toBe('armed');
        w.goto(at('09:00', NEXT_DAY));
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
        expect(prepares(open(w, 94))).toEqual([]);
        updated(w, '09:01');
        expect(w.plan(id).status).toBe('armed');
        open(w, 94, '09:01:05');
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('成交比時鐘事件先到：讀不到參考價時不判斷', () => {
        const { w, id } = evening();
        midnight(w);
        expect(prepares(open(w, 94))).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
    });

    it('假日整天讀不到參考價：下一個交易日開盤前自動解除，不先問', () => {
        const { w, id } = evening();
        midnight(w);
        w.goto(at('09:00', NEXT_DAY));
        expect(w.plan(id).status).toBe('held');
        midnight(w, DAY_AFTER);
        updated(w, '08:45', DAY_AFTER);
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(open(w, 94, '09:00:05', DAY_AFTER))).toEqual([id]);
    });

    it('除權息：參考價與昨收不同仍要使用者確認', () => {
        const { w, id } = evening();
        midnight(w);
        updated(w, '08:45', NEXT_DAY, 97);
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
    });

    it.each([['出場', [stop()], {}], ['進場', [leaf('price', { mode: 'touchGte', price: 101 })], ENTRY]] as const)('08:22 維護：開盤穿價的%s照送', (_name, all, action) => {
        const { w, id } = evening(undefined, [...all], action);
        midnight(w);
        updated(w, '08:00');
        w.now = at('08:22', NEXT_DAY);
        w.gapOpen('maintenance');
        w.goto(at('08:24', NEXT_DAY));
        w.gapClose('maintenance', at('08:22', NEXT_DAY));
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(open(w, _name === '出場' ? 94 : 102))).toEqual([id]);
    });

    it('缺口長度只計交易時段：08:50 到 09:00:30 算 30 秒', () => {
        const { w, id } = evening();
        updated(w, '08:45');
        w.now = at('08:50', NEXT_DAY);
        w.gapOpen('stream');
        w.goto(at('09:00:30', NEXT_DAY));
        w.gapClose('stream', at('08:50', NEXT_DAY));
        expect(prepares(open(w, 94, '09:00:31'))).toEqual([id]);
    });

    it.each([
        ['收盤後到開盤前', at('14:00'), true],
        ['跨越交易時段', at('13:20'), false],
    ])('重啟（%s）', (_name, from, sends) => {
        const { w, id } = evening();
        updated(w, '06:00');
        w.restart({ reopen: false });
        w.now += 1_000;
        w.gapClose('restart', from);
        const fired = prepares(open(w, 94));
        expect(fired).toEqual(sends ? [id] : []);
        if (!sends) expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('sidecar 在盤外換程序：沒有未結的委託就繼續監看；盤中仍全部暫停', () => {
        const { w, id } = evening();
        updated(w, '06:00');
        w.instanceId = 'i2';
        w.sendGates({ instanceId: 'i2' });
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(open(w, 96))).toEqual([]);
        w.instanceId = 'i3';
        w.sendGates({ instanceId: 'i3' });
        expect(w.plan(id)).toMatchObject({ status: 'paused', reason: 'instanceChanged' });
    });

    it('sidecar 在盤外換程序，但有結果不明的委託：全部暫停', () => {
        const { w, id } = evening();
        const other = w.arm([stop(99)]);
        w.now = at('10:00', NEXT_DAY);
        updated(w, '10:00');
        const third = w.arm([stop(99)]);
        expect(prepares(w.trade(98))).toContain(third);
        const key = w.send(third);
        w.result(key, { status: 'unknown', code: 'x', message: '', ref: null });
        w.now = at('20:00', NEXT_DAY);
        w.sendGates({ instanceId: 'i2' });
        expect(w.plan(id).status).toBe('paused');
        expect(w.plan(other).status).not.toBe('armed');
    });

    it('盤外自動解除的暫時停止不先問；盤中有成交時停過的仍先問；手動恢復一律先問', () => {
        const night = evening();
        updated(night.w, '05:00');
        night.w.sendGates({ webReachable: false });
        expect(night.w.plan(night.id).reason).toBe('webUnreachable');
        night.w.now = at('05:10', NEXT_DAY);
        night.w.sendGates({ webReachable: true });
        expect(prepares(open(night.w, 94))).toEqual([night.id]);

        const day = evening();
        day.w.now = at('11:00');
        const w = new World(at('10:00'));
        const id = w.arm([stop()], {}, long);
        w.trade(100);
        w.now = at('13:00');
        w.sendGates({ webReachable: false });
        w.now = at('13:20');
        w.trade(94);
        w.goto(at('13:36'));
        midnight(w);
        updated(w, '08:00', NEXT_DAY, 94);
        w.sendGates({ webReachable: true });
        expect(w.plan(id).status).toBe('armed');
        open(w, 93);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });

        const manual = evening();
        manual.w.now = at('20:00');
        manual.w.command({ op: 'pause', planId: manual.id });
        manual.w.now = at('20:01');
        manual.w.command({ op: 'resume', planId: manual.id });
        updated(manual.w, '08:00');
        open(manual.w, 94);
        expect(manual.w.plan(manual.id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });
});

describe('讀取延遲', () => {
    it('/info 過期只是還沒更新：不離開觸發流程，重讀後照送；一直讀不到才先問', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        expect(prepares(w.trade(94))).toEqual([id]);
        const gates = { ...w.gates, infoCheckedAt: w.now };
        w.now += 2_500;
        const before = w.effects.length;
        expect(w.prepare(id, { gates })).toEqual([]);
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(w.effects.slice(before))).toEqual([id]);
        expect(w.prepare(id)).toHaveLength(1);

        const x = new World();
        const y = x.arm([stop()]);
        x.trade(94);
        const old = { ...x.gates, infoCheckedAt: x.now };
        x.now += 2_500;
        x.prepare(y, { gates: old });
        x.tick(31_000);
        expect(x.plan(y)).toMatchObject({ status: 'needsConfirm', reason: 'exitNotSent' });
    });

    it('確定是正式環境：照舊停下', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(94);
        w.prepare(id, { gates: { ...w.gates, infoCheckedAt: w.now, env: 'production' } });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'envMismatch' });
    });
});

describe('被拒的委託', () => {
    const deadRow = (w: World, i: SendIntent, ordno: string) => w.row({ ordno, tag: i.tag, side: i.order.side, price: i.order.price, quantity: i.order.quantity, terminal: true });
    const refusedReport = (w: World, i: SendIntent, ordno: string) => w.report({
        eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'refused', tag: i.tag, ref: w.ref(ordno), fill: null,
    });

    it('被拒的委託出現在清單或回報：維持被拒，沒有假的「後來出現」', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(94);
        const key = w.send(id);
        w.result(key, { status: 'refused', code: '88', message: '', ref: w.ref('r1') });
        w.now += 1_000;
        refusedReport(w, intent(w, id), 'r1');
        w.orderList([deadRow(w, intent(w, id), 'r1')]);
        expect(intent(w, id).dispatch).toBe('refused');
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitRefused', alert: null });
    });

    it('結果不明後才看到被拒：記為被拒；早到的被拒回報不會被之後的接受回應蓋掉', () => {
        const w = new World();
        const a = w.arm([stop()]);
        w.trade(94);
        const key = w.send(a);
        w.result(key, { status: 'unknown', code: 'x', message: '', ref: null });
        refusedReport(w, intent(w, a), 'r1');
        expect(intent(w, a).dispatch).toBe('refused');
        expect(w.plan(a)).toMatchObject({ status: 'needsConfirm', reason: 'exitRefused' });

        const b = w.arm([stop(94)]);
        w.now += 61_000;
        w.sendGates();
        w.trade(93);
        const early = w.send(b);
        refusedReport(w, intent(w, b), 'r2');
        w.accept(early, 'r2');
        expect(intent(w, b).dispatch).toBe('refused');
        expect(w.plan(b)).toMatchObject({ status: 'needsConfirm', alert: null });
    });

    it.each(['refused', 'refusedLater'] as const)('連續三筆進場被拒（%s）：停止進場', how => {
        const w = new World();
        for (let n = 0; n < 3; n++) {
            w.now += 61_000;
            w.sendGates();
            const id = w.armEntry([leaf('price', { mode: 'touchGte', price: 101 + n })], { price: { kind: 'limitUp' } });
            w.trade(101 + n);
            const key = w.send(id);
            if (how === 'refused') {
                w.result(key, { status: 'refused', code: '88', message: '', ref: w.ref(`r${n}`) });
                w.orderList([deadRow(w, intent(w, id), `r${n}`)]);
            } else {
                w.accept(key, `r${n}`);
                refusedReport(w, intent(w, id), `r${n}`);
            }
            expect(w.state.engine.entryStopped.on).toBe(n === 2);
        }
    });
});

describe('出場單沒有全部成交', () => {
    const working = (quantity: number | 'allClosable' = 3, held = 5_000) => {
        const w = new World();
        w.positions(held);
        const id = w.arm([stop()], { quantity });
        w.trade(94);
        const key = w.send(id);
        w.accept(key, 'o1');
        return { w, id, key };
    };
    const cancelled = (w: World) => w.report({ eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'cancel', tag: null, ref: w.ref('o1'), fill: null });

    const listed = (w: World, id: string, filled: number) => {
        const i = intent(w, id);
        w.orderList([w.row({ ordno: 'o1', tag: i.tag, side: 'Sell', price: i.order.price, quantity: 3, filled, cancelled: 3 - filled, terminal: true })]);
    };

    it('在別處被刪：提醒到下一個交易日，確認時只送剩餘量', () => {
        const { w, id } = working();
        w.deal('o1', 1, 'f1');
        cancelled(w);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitUnfilled', askUntil: nextStockClose(w.now) });
        w.now += 5_000;
        w.sendGates();
        listed(w, id, 1);
        w.positions(4_000);
        const [again] = w.confirm(id);
        expect(w.state.engine.intents[again!]!.order.quantity).toBe(2);
        w.expectReplayEqual();
    });

    it('刪單回報比成交早到、清單還沒更新：先不送，避免多賣', () => {
        const { w, id } = working();
        cancelled(w);
        w.positions(5_000);
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, message: expect.stringContaining('委託頁') as string });
        listed(w, id, 2);
        w.now += 2_000;
        w.sendGates();
        w.positions(3_000);
        const [again] = w.confirm(id);
        expect(w.state.engine.intents[again!]!.order.quantity).toBe(1);
    });

    it('全部可賣：之後又買進的不會一起賣掉', () => {
        const { w, id } = working('allClosable', 3_000);
        w.deal('o1', 1, 'f1');
        cancelled(w);
        w.now += 5_000;
        w.sendGates();
        listed(w, id, 1);
        w.positions(8_000);
        const [again] = w.confirm(id);
        expect(w.state.engine.intents[again!]!.order.quantity).toBe(2);
    });

    it('收盤仍未成交：提醒到下一個交易日收盤', () => {
        const { w, id } = working();
        w.goto(at('14:31'));
        const i = intent(w, id);
        w.orderList([w.row({ ordno: 'o1', tag: i.tag, side: 'Sell', price: i.order.price, quantity: 3 })], true);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitUnfilled', askUntil: nextStockClose(at('14:31')) });
        w.goto(at('09:30', NEXT_DAY));
        expect(w.plan(id).status).toBe('needsConfirm');
    });

    it('使用者從條件單頁刪單：直接結束，不再提醒', () => {
        const { w, id, key } = working();
        w.command({ op: 'cancelOrder', intentKey: key });
        w.step({ type: 'cancelProgress', now: w.now, cancelKey: `${key}#c1`, status: 'dispatchStarted' });
        w.step({ type: 'cancelProgress', now: w.now, cancelKey: `${key}#c1`, status: 'accepted' });
        cancelled(w);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'none' });
    });

    it('提醒後才收到剩下的成交：自動結案', () => {
        const { w, id } = working();
        cancelled(w);
        expect(w.plan(id).status).toBe('needsConfirm');
        w.deal('o1', 3, 'f1');
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'filled' });
    });
});

describe('結束後才出現的委託', () => {
    it('設定提醒，看過後清除；提醒還在時不清除條件', () => {
        const w = new World();
        const id = w.armEntry([leaf('price', { mode: 'touchGte', price: 101 })]);
        w.trade(101);
        const key = w.send(id);
        w.result(key, { status: 'notSent', code: 'x', message: '', ref: null });
        expect(w.plan(id)).toMatchObject({ status: 'done', alert: null });
        w.now += 1_000;
        w.orderList([w.row({ ordno: 'late', tag: intent(w, id).tag, side: 'Buy', price: 101 })]);
        expect(w.plan(id)).toMatchObject({ status: 'done', alert: 'lateOrderFound' });
        expect(core.view(w.state, id, w.now)!.intents[0]!.dispatch).toBe('accepted');
        w.deal('late', 1, 'f1');
        w.goto(at('10:00') + 40 * 86_400_000);
        expect(w.plan(id)).toBeDefined();
        w.command({ op: 'acknowledge', planId: id });
        expect(w.plan(id).alert).toBeNull();
        w.expectReplayEqual();
        w.goto(w.now + 86_400_000);
        expect(w.state.engine.plans[id]).toBeUndefined();
    });
});

describe('測試模式', () => {
    const shadow = (): World => { const w = new World(); w.sendGates({ send: 'off' }); return w; };

    it('瀏覽器有同一部位的停損：影子條件照常監看與紀錄', () => {
        const w = shadow();
        w.command({ op: 'browser', digest: browser() });
        const id = w.arm([stop()]);
        w.tick(1_000);
        expect(w.plan(id).status).toBe('armed');
        expect(prepares(w.trade(94))).toEqual([id]);
        w.prepare(id);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'shadow' });
    });

    it('先問我：確認後記錄成測試，不送單', () => {
        const w = shadow();
        const id = w.arm([stop()], {}, { onFire: 'ask' });
        w.trade(94);
        expect(w.plan(id).status).toBe('needsConfirm');
        expect(w.confirm(id)).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'shadow' });
        expect(intent(w, id).dispatch).toBe('shadow');
    });
});

describe('確認被擋下', () => {
    it('留下原因：暫停、當日虧損上限', () => {
        const w = new World();
        const id = w.armEntry([leaf('price', { mode: 'touchGte', price: 101 })], {}, { onFire: 'ask' });
        w.trade(101);
        const notes = () => w.journal.flatMap(r => (r.body.t === 'note' ? [r.body.reason] : []));
        const confirmed = w.offer(id);
        w.command({ op: 'browser', digest: browser({ exits: [], entryBlocked: true, receivedAt: w.now }) });
        w.command({ op: 'confirm', planId: id });
        expect(notes()).toEqual(['entryBlocked']);
        w.command({ op: 'browser', digest: browser({ exits: [], receivedAt: w.now }) });
        w.command({ op: 'confirm', planId: id });
        w.prepare(id, { confirmed, gates: { ...w.gates, pausedAll: true } });
        expect(notes()).toEqual(['entryBlocked', 'pausedAll']);
    });
});

describe('價格範圍', () => {
    const draft = (w: World, price: number, guard: Plan['inputGuard']) => {
        const d = core.buildDraft(w.state, { plans: [planInput([leaf('price', { mode: 'touchGte', price })], { ...ENTRY, guard })], group: 'none', replaces: null }, w.ctx());
        if (!d.ok) throw new Error(d.code);
        return d.plans[0]!;
    };
    it('保存使用者填的範圍；改觸發價時自動範圍重算', () => {
        const w = new World();
        const first = draft(w, 101, { min: null, max: null });
        expect(first.inputGuard).toEqual({ min: null, max: null });
        expect(first.action.guard).toEqual({ min: 99, max: 103 });
        const second = draft(w, 108, first.inputGuard);
        expect(second.action.guard).toEqual({ min: 106, max: 110 });
        const own = draft(w, 101, { min: null, max: 102 });
        expect(own.inputGuard).toEqual({ min: null, max: 102 });
        expect(own.action.guard.max).toBe(102);
        expect(core.canonicalPlan(own)).not.toBe(core.canonicalPlan({ ...own, inputGuard: { min: null, max: null } }));
    });
});

it('有效期限的測試前提', () => { expect(stockDayEnd(at('10:00'))).toBe(at('13:30')); });

describe('推定失效：成交沒有交代', () => {
    const stopLoss = (more: Partial<PlanInput> = long) => {
        const w = new World();
        w.positions(10_000);
        const id = w.arm([stop()], { quantity: 5 }, more);
        w.trade(94);
        const key = w.send(id);
        w.accept(key, 'o1');
        return { w, id, key };
    };
    const listed = (w: World, id: string, patch: { filled?: number; cancelled?: number; terminal?: boolean }, refreshed = true) => {
        const i = intent(w, id);
        w.orderList([w.row({ ordno: 'o1', tag: i.tag, side: i.order.side, price: i.order.price, quantity: i.order.quantity, ref: { ...w.ref('o1'), orderDate: DAY }, ...patch })], refreshed);
    };
    const morning = (w: World) => {
        w.now = at('09:30', NEXT_DAY);
        w.orders = [];
        w.sendGates();
        w.sendSession({ tradingDay: NEXT_DAY, reference: 94, referenceCheck: 'ok' });
        w.tick(1_000);
        w.sendGates();
    };

    it('在場上時睡到隔天、成交回報漏失：成交不明，不可再賣一次', () => {
        const { w, id } = stopLoss();
        morning(w);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'unknownOutcome' });
        w.positions(5_000);
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, message: expect.stringContaining('委託頁') as string });
        w.command({ op: 'confirm', planId: id });
        expect(w.prepare(id)).toEqual([]);
        expect(w.intents(id)).toHaveLength(1);
        w.expectReplayEqual();
        w.restart();
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false });
    });

    it('14:30 後先等向券商更新的清單，逾時才算不明；沒有更新的清單不算數', () => {
        const { w, id } = stopLoss({});
        w.goto(at('14:31'));
        expect(w.plan(id).status).toBe('firing');
        listed(w, id, {}, false);
        expect(w.plan(id).status).toBe('firing');
        w.goto(at('14:36'));
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'unknownOutcome', askUntil: nextStockClose(w.now) });
        listed(w, id, {}, false);
        expect(w.plan(id).reason).toBe('unknownOutcome');
    });

    it.each<[string, { filled?: number; cancelled?: number; terminal?: boolean }, { status: string; result?: string; reason?: string }]>([
        ['全部成交', { filled: 5, terminal: true }, { status: 'done', result: 'filled' }],
        ['刪單數量清楚', { filled: 2, cancelled: 3, terminal: true }, { status: 'needsConfirm', reason: 'exitUnfilled' }],
        ['收盤仍掛著', { filled: 2 }, { status: 'needsConfirm', reason: 'exitUnfilled' }],
        ['已終結但沒有數量', { terminal: true }, { status: 'needsConfirm', reason: 'exitUnfilled' }],
    ])('向券商更新的清單有交代（%s）：等待中與已判為不明後都採用', (_name, row, expected) => {
        for (const late of [false, true]) {
            const { w, id } = stopLoss();
            w.goto(at(late ? '14:40' : '14:31'));
            listed(w, id, row);
            expect(w.plan(id)).toMatchObject(expected);
            w.expectReplayEqual();
            if (expected.status === 'done') continue;
            morning(w);
            w.positions(10_000 - (row.filled ?? 0) * 1_000);
            const [again] = w.confirm(id);
            expect(w.state.engine.intents[again!]!.order.quantity).toBe(5 - (row.filled ?? 0));
        }
    });

    it('刪單回報後清單一直沒有交代：過多久都不可直接確認剩餘量', () => {
        const { w, id } = stopLoss();
        w.report({ eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'cancel', tag: null, ref: w.ref('o1'), fill: null });
        w.now += 10 * 60_000;
        w.sendGates();
        w.positions(10_000);
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, message: expect.stringContaining('委託頁') as string });
        listed(w, id, { terminal: true, filled: 1 });
        const [again] = w.confirm(id);
        expect(w.state.engine.intents[again!]!.order.quantity).toBe(4);
        w.expectReplayEqual();
    });

    it('第二次送出也不明：第一次的紀錄不能拿來證明', () => {
        const { w, id } = stopLoss();
        w.goto(at('14:31'));
        listed(w, id, { filled: 2 });
        morning(w);
        w.positions(8_000);
        const [again] = w.confirm(id);
        expect(w.start(again!).ok).toBe(true);
        w.accept(again!, 'o2');
        const first = w.intents(id)[0]!;
        const old = w.row({ ordno: 'o1', tag: first.tag, price: first.order.price, quantity: 5, filled: 2, ref: { ...w.ref('o1'), orderDate: DAY } });
        w.goto(at('14:36', NEXT_DAY));
        expect(w.plan(id).reason).toBe('unknownOutcome');
        w.orderList([old], true);
        expect(w.plan(id).reason).toBe('unknownOutcome');
        w.expectReplayEqual();
    });

    it('進場單：不會再送，但要提醒使用者核對', () => {
        const w = new World();
        const id = w.armEntry([leaf('price', { mode: 'touchGte', price: 101 })], { price: { kind: 'limitUp' } });
        w.trade(101);
        w.accept(w.send(id), 'o1');
        w.goto(at('14:40'));
        expect(w.plan(id)).toMatchObject({ status: 'done', alert: 'unknownOutcome' });
    });
});

describe('沒有當日合約資料', () => {
    it('開盤後一直沒有：轉為暫時無法監看；讀到後先問，不當成即時觸發', () => {
        const w = new World(at('08:00'));
        const id = w.arm([stop()], {}, long);
        w.restart();
        w.state = { ...w.state, runtime: { ...w.state.runtime, sessions: {} } };
        w.goto(at('08:59:59'));
        expect(w.plan(id).status).toBe('armed');
        w.goto(at('09:00'));
        w.trade(94);
        w.goto(at('09:00:10'));
        expect(w.plan(id).status).toBe('armed');
        w.goto(at('09:00:16'));
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'referenceChanged' });
        w.now += 1_000;
        w.sendSession();
        expect(w.plan(id).status).toBe('armed');
        w.now += 1_000;
        w.trade(94);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('盤中啟用時合約晚一點才到：不會閃一下暫停', () => {
        const w = new World();
        w.state = { ...w.state, runtime: { ...w.state.runtime, sessions: {} } };
        const id = w.arm([stop()]);
        w.tick(1_000);
        expect(w.plan(id).status).toBe('armed');
        w.sendSession();
        expect(prepares(w.trade(94))).toEqual([id]);
    });
});

describe('手動恢復後還沒判斷就重啟', () => {
    it.each([['日誌', false], ['快照', true]])('隔天開盤仍穿價（由%s還原）：先問', (_name, snapshot) => {
        const w = new World();
        const id = w.arm([stop()], {}, long);
        w.trade(100);
        w.goto(at('13:36'));
        w.now = at('20:00');
        w.command({ op: 'pause', planId: id });
        w.now = at('20:01');
        w.command({ op: 'resume', planId: id });
        for (const hour of ['21:00', '22:00']) { w.now = at(hour); w.restart({ snapshot }); }
        w.expectReplayEqual();
        w.now = at('08:45', NEXT_DAY);
        w.sendSession({ tradingDay: NEXT_DAY, reference: 100, referenceCheck: 'ok' });
        w.now = at('09:00:05', NEXT_DAY);
        expect(prepares(w.trade(94))).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('已經判斷過就清除：之後重啟不再先問', () => {
        const w = new World();
        const id = w.arm([stop()], {}, long);
        w.trade(100);
        w.command({ op: 'pause', planId: id });
        w.command({ op: 'resume', planId: id });
        w.now += 1_000;
        w.trade(99);
        w.goto(at('13:36'));
        w.now = at('21:00');
        w.restart();
        w.now = at('08:45', NEXT_DAY);
        w.sendSession({ tradingDay: NEXT_DAY, reference: 99, referenceCheck: 'ok' });
        w.now = at('09:00:05', NEXT_DAY);
        expect(prepares(w.trade(94))).toEqual([id]);
    });
});
