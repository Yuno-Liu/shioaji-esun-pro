// 瀏覽器回報的虧損上限與鎖單、合約標示的暫停交易、讀不到委託清單、清除舊條件
import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { BrowserDigest } from './model';
import { PRUNE_AFTER_MS, REASONS } from './model';
import { at, leaf, NEXT_DAY, prepares, World } from './test-kit';

const stop = () => leaf('price', { mode: 'touchLte', price: 95 });
const lease = (w: World, patch: Partial<BrowserDigest> = {}) => w.command({
    op: 'browser', digest: { clientId: 'c1', label: 'PC', locked: false, entryBlocked: false, exits: null, receivedAt: w.now, leaseUntil: w.now + 90_000, ...patch },
});

describe('當日虧損達上限：只停進場', () => {
    it('進場暫停監看、出場照送；同一瀏覽器解除後依恢復規則，已穿價先問', () => {
        const w = new World();
        const entry = w.armEntry([stop()]);
        const exit = w.arm([stop()]);
        w.trade(100);
        lease(w, { entryBlocked: true });
        expect(w.plan(entry)).toMatchObject({ status: 'held', reason: 'entryBlocked' });
        expect(w.plan(exit).status).toBe('armed');
        expect(w.state.engine.pausedAll.on).toBe(false);
        w.now += 1000;
        expect(prepares(w.trade(95))).toEqual([exit]);
        w.send(exit);
        // 別的瀏覽器回報沒有達上限：不解除
        lease(w, { clientId: 'c2' });
        expect(w.plan(entry).status).toBe('held');
        w.now += 1000;
        lease(w);
        expect(w.plan(entry).status).toBe('armed');
        w.now += 1000;
        expect(prepares(w.trade(95))).toEqual([]);
        expect(w.plan(entry)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
        w.expectReplayEqual();
    });

    it('瀏覽器關掉：租約到期後當天仍有效，當日收盤後解除，隔天恢復監看', () => {
        const w = new World();
        const id = w.armEntry([stop()], {}, { validity: { kind: 'date', date: NEXT_DAY, session: 'day' } });
        w.trade(100);
        lease(w, { entryBlocked: true });
        w.goto(at('13:29'));
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'entryBlocked' });
        w.restart();
        expect(w.plan(id).status).toBe('held');
        w.goto(at('13:30'));
        expect(w.plan(id).reason).not.toBe('entryBlocked');
        w.now = at('09:00', NEXT_DAY);
        w.sendGates();
        w.sendSession({ tradingDay: NEXT_DAY });
        expect(w.plan(id).reason).not.toBe('entryBlocked');
    });

    it('觸發後、prepare 前與 prepare 後才達上限：都不送', () => {
        const w = new World();
        const a = w.armEntry([stop()]);
        w.trade(95);
        // 只剩 prepare() 自己的檢查：直接換掉狀態，不經過 command
        const digest = { clientId: 'c1', label: '', locked: false, entryBlocked: true, exits: null, receivedAt: w.now, leaseUntil: w.now };
        const blocked = { ...w.state, engine: { ...w.state.engine, browsers: { c1: digest } } };
        const r = core.prepare(blocked, a, w.prepareFacts());
        expect(r.intentKeys).toEqual([]);
        expect(r.state.engine.plans[a]).toMatchObject({ status: 'held', reason: 'entryBlocked' });

        const [key] = w.prepare(a);
        lease(w, { entryBlocked: true });
        expect(w.start(key!)).toMatchObject({ ok: false, reason: 'entryBlocked' });
        expect(w.state.engine.intents[key!]!.dispatch).toBe('notSent');
        w.expectReplayEqual();
    });

    it('prepare 後才達上限：出場不受影響', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        const [key] = w.prepare(id);
        lease(w, { entryBlocked: true });
        expect(w.start(key!).ok).toBe(true);
    });

    it('待確認的進場不能報價也不能確認；解除後可以', () => {
        const w = new World();
        const id = w.armEntry([stop()], {}, { onFire: 'ask' });
        w.trade(95);
        expect(w.plan(id).status).toBe('needsConfirm');
        const offer = w.offer(id);
        lease(w, { entryBlocked: true });
        expect(w.plan(id).status).toBe('needsConfirm');
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, message: REASONS.entryBlocked.text });
        expect(prepares(w.command({ op: 'confirm', planId: id }))).toEqual([]);
        expect(w.prepare(id, { confirmed: offer })).toEqual([]);
        lease(w);
        expect(w.confirm(id)).toHaveLength(1);
    });

    it('待確認的出場照常可以確認', () => {
        const w = new World();
        const id = w.arm([stop()], {}, { onFire: 'ask' });
        w.trade(95);
        lease(w, { entryBlocked: true });
        expect(w.confirm(id)).toHaveLength(1);
    });

    it('使用者表示那個瀏覽器的停損停利已不存在：虧損上限仍有效', () => {
        const w = new World();
        const id = w.armEntry([stop()]);
        lease(w, { entryBlocked: true });
        w.command({ op: 'dismissBrowser', clientId: 'c1' });
        expect(w.plan(id)).toMatchObject({ status: 'held', reason: 'entryBlocked' });
        lease(w);
        w.command({ op: 'dismissBrowser', clientId: 'c1' });
        expect(w.state.engine.browsers).toEqual({});
    });
});

describe('鎖單只在剛鎖上時全部暫停', () => {
    it('別處恢復後，續租的 locked 不再暫停；解鎖後再鎖才會', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        lease(w, { locked: true });
        expect(w.plan(id)).toMatchObject({ status: 'paused', reason: 'riskLocked' });
        w.command({ op: 'resumeAll', reason: 'userPaused' });
        w.now += 30_000;
        lease(w, { locked: true });
        expect(w.state.engine.pausedAll.on).toBe(false);
        w.verified();
        w.trade(100);
        // 恢復後真的可以送出，不會在 prepare 又被暫停
        w.now += 1000;
        w.trade(95);
        w.send(id);
        w.restart();
        lease(w, { locked: true });
        expect(w.state.engine.pausedAll.on).toBe(false);
        // 另一個瀏覽器剛鎖上
        lease(w, { clientId: 'c2', locked: true });
        expect(w.state.engine.pausedAll.on).toBe(true);
        w.command({ op: 'resumeAll', reason: 'userPaused' });
        lease(w);
        expect(w.state.engine.pausedAll.on).toBe(false);
        lease(w, { locked: true });
        expect(w.state.engine.pausedAll.on).toBe(true);
        w.expectReplayEqual();
    });
});

describe('讀不到委託清單', () => {
    it('進場：先問 ordersUnreadable；庫存讀不到維持 positionUnknown', () => {
        for (const [patch, reason] of [[{ orders: null }, 'ordersUnreadable'], [{ positions: null }, 'positionUnknown']] as const) {
            const w = new World();
            const id = w.armEntry([stop()]);
            w.trade(95);
            expect(w.prepare(id, patch)).toEqual([]);
            expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason });
        }
    });
});

describe('合約標示暫停交易', () => {
    it('true：不判斷（時間條件也是）；恢復交易後才判斷', () => {
        const w = new World();
        const price = w.arm([stop()]);
        const time = w.arm([leaf('flatten', { time: '10:01' })]);
        w.trade(100);
        w.sendSession({ suspended: true });
        expect(prepares(w.trade(90))).toEqual([]);
        expect(prepares(w.goto(at('10:02')))).toEqual([]);
        for (const id of [price, time]) expect(core.leaves(w.state, id, w.now)[0]).toMatchObject({ value: 'unknown', reason: 'suspended' });
        expect(prepares([...w.sendSession({ suspended: false }), ...w.trade(90)]).sort()).toEqual([price, time].sort());
    });

    it('null：不可當成沒有暫停，沿用五檔兩側全空的推測；一般行情照常判斷', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        w.sendSession({ suspended: null });
        w.book([], []);
        w.goto(w.now + 61_000);
        expect(core.leaves(w.state, id, w.now)[0]).toMatchObject({ value: 'unknown', reason: 'suspended' });
        expect(prepares(w.trade(95))).toEqual([id]);
    });

    it('觸發後、送出前才暫停：prepare 與 startDispatch 都不送', () => {
        const w = new World();
        const a = w.arm([stop()]);
        const b = w.arm([stop()]);
        w.trade(95);
        const [key] = w.prepare(b);
        const contract = w.facts({ session: { ...w.session, suspended: true } });
        expect(w.prepare(a, { contract })).toEqual([]);
        expect(w.plan(a)).toMatchObject({ status: 'needsConfirm', reason: 'suspended' });
        expect(w.start(key!, { contract })).toMatchObject({ ok: false, reason: 'suspended' });
    });
});

describe('清除早已結束的條件', () => {
    const later = (w: World, ms = PRUNE_AFTER_MS + 86_400_000) => { w.now += ms; w.step({ type: 'clock', now: w.now }); };

    it('結束超過 30 天：條件、送單、保留帳、刪單一起清除；重播與重啟等價', () => {
        const w = new World();
        const gone = w.arm([stop()], { quantity: 2 });
        const cancelled = w.arm([stop()]);
        w.command({ op: 'cancel', planId: cancelled });
        w.trade(95);
        const key = w.send(gone);
        w.accept(key, 'o1');
        w.command({ op: 'cancelOrder', intentKey: key });
        w.deal('o1', 2, 's1');
        expect(w.plan(gone).status).toBe('done');
        later(w, PRUNE_AFTER_MS - 86_400_000);
        expect(Object.keys(w.state.engine.plans)).toHaveLength(2);
        later(w, 2 * 86_400_000);
        const { plans, intents, reservations, cancels } = w.state.engine;
        expect([plans, intents, reservations, cancels]).toEqual([{}, {}, {}, {}]);
        expect(w.journal.at(-1)!.body).toEqual({ t: 'pruned', planIds: [gone, cancelled] });
        w.expectReplayEqual();
        w.restart();
        w.arm([stop()]);
        w.expectReplayEqual();
    });

    it('同一天只清一次；仍有不明委託或還在場上的條件不清', () => {
        const w = new World();
        const unknown = w.arm([stop()]);
        const old = w.arm([stop()]);
        w.command({ op: 'cancel', planId: old });
        w.trade(95);
        const key = w.send(unknown);
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        later(w);
        expect(Object.keys(w.state.engine.plans)).toEqual([unknown]);
        expect(w.state.engine.intents[key]!.dispatch).toBe('unknown');
        const events = w.journal.length;
        w.tick(1000);
        expect(w.journal).toHaveLength(events);
    });

    it('標記還在監看期內不清', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        const key = w.send(id);
        w.result(key, { status: 'unknown', code: 'timeout', message: '', ref: null });
        w.now += PRUNE_AFTER_MS + 86_400_000;
        // 即使條件已結束，不明的委託仍要留著
        const over = { ...w.state, engine: { ...w.state.engine, plans: { [id]: { ...w.plan(id), status: 'cancelled' as const, updatedAt: 0 } } } };
        expect(core.step(over, { type: 'clock', now: w.now }).state.engine.plans[id]).toBeDefined();
        w.command({ op: 'resolve', intentKey: key, decision: { result: 'notSent' } });
        const until = w.state.engine.intents[key]!.watchTagUntil!;
        expect(until).toBeGreaterThan(w.now);
        const watching = { ...w.state, engine: { ...w.state.engine, plans: { [id]: { ...w.plan(id), status: 'cancelled' as const, updatedAt: 0 } } } };
        const clock = (now: number) => core.step(watching, { type: 'clock', now }).state.engine.plans[id];
        expect(clock(until - 1)).toBeDefined();
        expect(clock(until + 86_400_000)).toBeUndefined();
    });

    it('還沒結束的條件不可清除：journal 視為損毀', () => {
        const w = new World();
        const id = w.arm([stop()]);
        expect(() => core.applyJournal(w.state, { v: 1, seq: w.state.engine.seq + 1, epoch: 1, at: w.now, crc: '', body: { t: 'pruned', planIds: [id] } })).toThrow();
    });
});
