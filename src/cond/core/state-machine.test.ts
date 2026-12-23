import { describe, expect, it } from 'vitest';
import { core, JournalError } from './index';
import { DISPATCH_TRANSITIONS, PLAN_TRANSITIONS, SCHEMA_VERSION, type DispatchOutcome, type DispatchStatus, type JournalBody, type PlanStatus } from './model';
import { emptyProgress } from './progress';
import { reduce } from './reducer';
import { at, leaf, NEXT_DAY, prepares, World } from './test-kit';

const statuses = Object.keys(PLAN_TRANSITIONS) as PlanStatus[];
const dispatches = Object.keys(DISPATCH_TRANSITIONS) as DispatchStatus[];

describe('journal 套用：合法轉移全部接受，其他全部拒絕', () => {
    const w = new World();
    const id = w.armRaw({ id: 'p1' });
    const base = w.state.engine;

    it.each(statuses.flatMap(from => statuses.map(to => [from, to] as const)))('Plan %s → %s', (from, to) => {
        const engine = { ...base, plans: { [id]: { ...base.plans[id]!, status: from } } };
        const body: JournalBody = { t: 'planStatus', planId: id, rev: engine.plans[id]!.rev + 1, from, to, reason: null, result: null };
        if (PLAN_TRANSITIONS[from].includes(to)) expect(reduce(engine, body, 1).plans[id]!.status).toBe(to);
        else expect(() => reduce(engine, body, 1)).toThrow(JournalError);
    });

    const w2 = new World();
    const p2 = w2.arm([leaf('price', { mode: 'touchLte', price: 95 })]);
    w2.trade(95);
    const key = w2.prepare(p2)[0]!;
    const sent = w2.state.engine;
    const move = (to: DispatchStatus): JournalBody | null => {
        const outcome: DispatchOutcome | null = to === 'accepted' ? { status: to, ref: w2.ref('o1'), reserved: false, instanceId: 'i1' }
            : to === 'shadow' ? { status: to } : to === 'refused' || to === 'notSent' || to === 'unknown' ? { status: to, code: 'x', message: '', ref: null } : null;
        if (outcome) return { t: 'dispatchResult', intentKey: key, outcome };
        if (to === 'dispatchStarted') return { t: 'dispatchStarted', intentKey: key, at: 1 };
        return to === 'closedNotSent' ? { t: 'resolved', intentKey: key, decision: { result: 'notSent' } } : null;
    };

    it.each(dispatches.flatMap(from => dispatches.map(to => [from, to] as const)))('委託 %s → %s', (from, to) => {
        const engine = { ...sent, intents: { [key]: { ...sent.intents[key]!, dispatch: from } } };
        const body = move(to);
        if (!body) return expect(DISPATCH_TRANSITIONS[from].includes(to)).toBe(false);
        if (DISPATCH_TRANSITIONS[from].includes(to)) expect(reduce(engine, body, 1).intents[key]!.dispatch).toBe(to);
        else expect(() => reduce(engine, body, 1)).toThrow(JournalError);
    });

    it('版本跳號、序號不連續、重複啟用、找不到對象都拒絕', () => {
        const rec = (body: JournalBody, seq = base.seq + 1, v: typeof SCHEMA_VERSION = SCHEMA_VERSION) => ({ v, seq, epoch: 1, at: 1, body, crc: '' });
        const note: JournalBody = { t: 'note', planId: null, reason: 'askFirst' };
        expect(() => core.applyJournal(w.state, rec(note, base.seq + 2))).toThrow(JournalError);
        expect(() => core.applyJournal(w.state, rec(note, base.seq))).toThrow(JournalError);
        expect(() => core.applyJournal(w.state, rec(note, base.seq + 1, 2 as 1))).toThrow(JournalError);
        expect(() => core.applyJournal(w.state, rec({ t: 'planArmed', plan: base.plans[id]! }))).toThrow(JournalError);
        expect(() => core.applyJournal(w.state, rec({ t: 'orderProgress', intentKey: 'constructor', progress: emptyProgress() }))).toThrow(JournalError);
        expect(() => core.applyJournal(w.state, rec({ t: 'nope' } as never))).toThrow(JournalError);
        expect(() => core.restore({ ...base, schema: 2 as 1 })).toThrow(JournalError);
    });
});

describe('指令與觸發', () => {
    const stop = () => leaf('price', { mode: 'touchLte', price: 95 });

    it('輸入的 state 不會被改動（落盤失敗時可以捨棄）', () => {
        const w = new World();
        const id = w.arm([stop()]);
        const before = JSON.stringify(w.state);
        const kept = w.state;
        const r = core.step(w.state, { type: 'market', now: w.now, event: { type: 'trade', code: '2330', at: w.now, close: 90, volume: 1, totalVolume: 1, high: 100, low: 90, avgPrice: 95, tickSide: 'inner', simulated: false } });
        core.prepare(r.state, id, w.prepareFacts());
        expect(JSON.stringify(kept)).toBe(before);
    });

    it('同一次觸發只要求一次 prepare；重複呼叫 prepare 不會再送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        expect(prepares(w.trade(95))).toEqual([id]);
        expect(prepares(w.trade(94))).toEqual([]);
        expect(prepares(w.tick(1000))).toEqual([]);
        expect(w.prepare(id)).toHaveLength(1);
        expect(w.prepare(id)).toEqual([]);
        w.trade(93);
        expect(w.intents(id)).toHaveLength(1);
        w.expectReplayEqual();
    });

    it('prepare 沒有送成也用掉這次觸發：確認一次只能用一次，不會因為再呼叫 prepare 而送出', () => {
        const w = new World();
        const asked = w.arm([stop()], {}, { onFire: 'ask' });
        w.trade(95);
        const confirmed = w.offer(asked);
        w.command({ op: 'confirm', planId: asked });
        expect(w.prepare(asked, { confirmed, contract: w.facts({ session: { ...w.session, suspended: true } }) })).toEqual([]);
        // 條件仍在需要確認、報價仍有效，但必須由使用者再確認
        expect(w.plan(asked).status).toBe('needsConfirm');
        const again = w.offer(asked);
        expect(w.prepare(asked, { confirmed: again })).toEqual([]);
        expect(w.intents(asked)).toEqual([]);
        expect(w.confirm(asked)).toHaveLength(1);
    });

    it.each(['pause', 'cancel', 'pauseAll', 'expire', 'lock'] as const)('條件成立後、prepare 之前 %s：不送出', how => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        if (how === 'pauseAll') w.command({ op: 'pauseAll', reason: 'userPaused' });
        else if (how === 'expire') w.now = at('13:30');
        else if (how === 'lock') w.command({ op: 'browser', digest: { clientId: 'c', label: '', locked: true, entryBlocked: false, exits: null, receivedAt: w.now, leaseUntil: w.now + 90_000 } });
        else w.command({ op: how, planId: id });
        expect(w.prepare(id)).toEqual([]);
        expect(w.intents(id)).toEqual([]);
        expect(w.plan(id).status).toBe(how === 'cancel' ? 'cancelled' : how === 'expire' ? 'needsConfirm' : 'paused');
        w.trade(90);
        expect(w.intents(id)).toEqual([]);
        w.expectReplayEqual();
    });

    it('暫停後恢復：先等第一筆成交，已穿價就先問', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(100);
        w.command({ op: 'pause', planId: id });
        w.now += 1000;
        w.trade(90);
        w.now += 1000;
        w.command({ op: 'resume', planId: id });
        expect(w.plan(id).status).toBe('armed');
        w.now += 1000;
        expect(prepares(w.trade(94))).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'crossedInGap' });
    });

    it('恢復全部只恢復被全部暫停的條件', () => {
        const w = new World();
        const a = w.arm([stop()]);
        const b = w.arm([stop()]);
        w.command({ op: 'pause', planId: a });
        w.command({ op: 'pauseAll', reason: 'riskLocked' });
        expect(w.plan(b)).toMatchObject({ status: 'paused', reason: 'riskLocked' });
        w.command({ op: 'resume', planId: a });
        expect(w.plan(a).status).toBe('paused');
        w.command({ op: 'resumeAll', reason: 'userPaused' });
        expect([w.plan(a).status, w.plan(b).status]).toEqual(['paused', 'armed']);
        expect(w.state.engine.pausedAll.on).toBe(false);
        w.expectReplayEqual();
    });

    it('全部暫停在重啟後仍然有效，且期間建立的條件也是暫停', () => {
        const w = new World();
        const a = w.arm([stop()]);
        w.command({ op: 'pauseAll', reason: 'userPaused' });
        w.restart();
        const b = w.arm([stop()]);
        w.trade(90);
        expect([w.plan(a).status, w.plan(b).status]).toEqual(['paused', 'paused']);
    });

    it('先問我：只進入需要確認；確認後才送，attempt 為 1', () => {
        const w = new World();
        const id = w.arm([stop()], {}, { onFire: 'ask' });
        w.trade(95);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'askFirst' });
        const keys = w.confirm(id);
        expect(keys).toEqual([`${id}#1#0`]);
        expect(w.plan(id).status).toBe('firing');
    });

    it('重複啟用回目前狀態；取代的條件已送出時不啟用新的', () => {
        const w = new World();
        const a = w.arm([stop()]);
        const armed = w.plan(a);
        w.command({ op: 'arm', draftId: 'x', plans: [{ ...armed, status: 'draft' }] });
        expect(w.plan(a)).toEqual(armed);
        const b = w.arm([stop()], {}, {}, a);
        expect([w.plan(a).status, w.plan(b).status]).toEqual(['cancelled', 'armed']);
        w.trade(95);
        w.prepare(b);
        w.armRaw({ id: 'c', replaces: b });
        expect(w.plan('c')).toBeUndefined();
        w.expectReplayEqual();
    });

    it('不在第一批範圍的條件即使直接送進來也不啟用', () => {
        const w = new World();
        w.armRaw({ id: 'x1', env: 'production' });
        w.armRaw({ id: 'x2', account: { broker: 'esun', kind: 'S', key: 'e', mask: '1' } });
        expect(Object.keys(w.state.engine.plans)).toEqual([]);
    });

    it('伺服器 30 秒沒有回來 prepare：轉成需要確認，之後才到的 prepare 不送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        w.tick(31_000);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitNotSent' });
        expect(w.prepare(id)).toEqual([]);
    });
});

describe('收盤', () => {
    it('13:30 收盤成交才觸發：需要確認，期限到下一個交易日，盤後不能確認', () => {
        const w = new World(at('13:20'));
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })]);
        w.now = at('13:30');
        w.trade(94);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'closingTrade', askUntil: at('13:30', NEXT_DAY) });
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, code: 'NOT_TRADABLE_NOW' });
        w.goto(at('20:00'));
        expect(w.plan(id).status).toBe('needsConfirm');
        w.now = at('09:05', NEXT_DAY);
        w.sendGates();
        w.sendSession({ tradingDay: NEXT_DAY, reference: 94 });
        w.positions();
        w.last = 93;
        expect(w.confirm(id)).toHaveLength(1);
        w.expectReplayEqual();
    });

    it('到期前沒有確認就到期', () => {
        const w = new World();
        const id = w.arm([leaf('price', { mode: 'touchLte', price: 95 })], {}, { onFire: 'ask' });
        w.trade(95);
        w.goto(at('13:30'));
        expect(w.plan(id).status).toBe('expired');
    });
});
