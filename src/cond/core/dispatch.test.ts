import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { Action, Gates } from './model';
import { DEFAULT_LIMITS } from './model';
import { at, leaf, World } from './test-kit';

const stop = () => leaf('price', { mode: 'touchLte', price: 95 });
const rise = () => leaf('price', { mode: 'touchGte', price: 105 });

function triggered(action: Partial<Action> = {}, start = at('10:00'), price = 95): { w: World; id: string } {
    const w = new World(start);
    const id = w.arm([stop()], action);
    w.trade(price);
    return { w, id };
}
const orderOf = (w: World, id: string) => w.intents(id).at(-1)!.order;

describe('送出前的閘門：任一不符都不產生送單', () => {
    const cases: [string, Partial<Gates>, string][] = [
        ['正式環境', { env: 'production' }, 'held'],
        ['環境未知', { env: null }, 'held'],
        ['沒有 instance', { instanceId: null }, 'held'],
        ['/info 超過 2 秒', { infoCheckedAt: at('10:00') - 2001 }, 'armed'],
        ['/info 沒讀到', { infoCheckedAt: null }, 'armed'],
        ['網頁服務連不到', { webReachable: false }, 'held'],
        ['全部暫停', { pausedAll: true }, 'paused'],
        ['安全模式', { safeMode: true }, 'armed'],
        ['instance 改變', { instanceId: 'i9' }, 'paused'],
    ];
    it.each(cases)('prepare：%s', (_name, patch, status) => {
        const { w, id } = triggered();
        expect(w.prepare(id, { gates: { ...w.gates, ...patch } })).toEqual([]);
        expect(w.plan(id).status).toBe(status);
        expect(w.intents(id)).toEqual([]);
        w.expectReplayEqual();
    });

    it.each([...cases, ['世代編號改變', { epoch: 2 }, ''] as (typeof cases)[number]])('startDispatch：%s', (_name, patch) => {
        const { w, id } = triggered();
        const [key] = w.prepare(id);
        const r = w.start(key!, { gates: { ...w.gates, ...patch } });
        expect(r.ok).toBe(false);
        expect(w.intents(id)[0]!.dispatch).toBe('notSent');
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'exitNotSent' });
        expect(w.start(key!).ok).toBe(false);
        w.expectReplayEqual();
    });

    it.each([
        [{ env: 'production' }, 'envMismatch'], [{ env: null }, 'envMismatch'], [{ pausedAll: true }, 'pausedAll'], [{ safeMode: true }, 'safeMode'],
        [{ epoch: 2 }, 'safeMode'], [{ instanceId: 'i9' }, 'instanceChanged'], [{ send: 'off' }, 'sendOff'], [{}, null],
    ] as [Partial<Gates>, string | null][])('finalCheck %j → %s', (patch, reason) => {
        const { w, id } = triggered();
        const key = w.send(id);
        expect(core.finalCheck(w.state, key, { ...w.gates, ...patch })).toBe(reason);
    });

    it('finalCheck：還沒開始送、已有結果、期間全部暫停都不可送', () => {
        const { w, id } = triggered();
        const [key] = w.prepare(id);
        expect(core.finalCheck(w.state, key!, w.gates)).toBe('planChanged');
        w.start(key!);
        w.command({ op: 'pauseAll', reason: 'riskLocked' });
        expect(core.finalCheck(w.state, key!, w.gates)).toBe('pausedAll');
        w.result(key!, { status: 'notSent', code: 'pausedAll', message: '', ref: null });
        expect(core.finalCheck(w.state, key!, w.gates)).toBe('planChanged');
        expect(w.plan(id).status).toBe('needsConfirm');
    });

    it('等待速率時可以取消與暫停；已開始送出就來不及', () => {
        for (const [op, entry, expected] of [
            ['cancel', false, { status: 'done', result: 'notSent' }], ['cancel', true, { status: 'done', result: 'notSent' }],
            ['pause', false, { status: 'needsConfirm', reason: 'exitNotSent' }], ['pause', true, { status: 'done', result: 'notSent' }],
        ] as const) {
            const w = new World();
            const id = entry ? w.armEntry([stop()]) : w.arm([stop()]);
            w.trade(95);
            const [key] = w.prepare(id);
            w.command({ op, planId: id });
            expect(w.plan(id)).toMatchObject(expected);
            expect(w.start(key!).ok).toBe(false);
        }
        const { w, id } = triggered();
        const key = w.send(id);
        w.command({ op: 'cancel', planId: id });
        w.command({ op: 'pauseAll', reason: 'userPaused' });
        expect(w.plan(id).status).toBe('firing');
        expect(w.state.engine.intents[key]!.dispatch).toBe('dispatchStarted');
    });

    it('影子模式：只記錄，不要求送出', () => {
        const { w, id } = triggered();
        expect(w.prepare(id, { gates: { ...w.gates, send: 'off' } })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'done', result: 'shadow' });
        expect(w.intents(id)[0]).toMatchObject({ dispatch: 'shadow', order: { quantity: 1 } });
        expect(w.effects.some(e => e.type === 'dispatch')).toBe(false);
        expect(w.state.engine.reservations[w.intents(id)[0]!.key]!.released).toBe(true);
        const b = triggered();
        const [key] = b.w.prepare(b.id);
        expect(b.w.start(key!, { gates: { ...b.w.gates, send: 'off' } })).toMatchObject({ ok: false, reason: 'sendOff' });
        expect(b.w.plan(b.id).result).toBe('shadow');
        b.w.expectReplayEqual();
    });

    it('進場讀不到委託：先問；用不到庫存，讀不到照送', () => {
        for (const [patch, sent] of [[{ orders: null }, 0], [{ positions: null }, 1]] as const) {
            const w = new World();
            const id = w.armEntry([stop()]);
            w.trade(95);
            expect(w.prepare(id, patch)).toHaveLength(sent);
            expect(w.plan(id).status).toBe(sent ? 'firing' : 'needsConfirm');
        }
    });

    it('標記不足或重複：丟出例外，不會送出', () => {
        const { w, id } = triggered();
        expect(() => core.prepare(w.state, id, w.prepareFacts({ tags: [] }))).toThrow();
        w.prepare(id, { tags: ['cdup01'] });
        const b = w.arm([stop()]);
        w.trade(95);
        expect(() => core.prepare(w.state, b, w.prepareFacts({ tags: ['cdup01'] }))).toThrow();
    });
});

describe('時段', () => {
    it('今天沒有真實成交、商品已收盤：不送', () => {
        const w = new World();
        const id = w.arm([stop()]);
        w.trade(95);
        const facts = w.facts();
        expect(w.prepare(id, { contract: { ...facts, session: { ...facts.session, phase: 'closed' } } })).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'marketClosed' });
        const w2 = new World();
        w2.sendSession({ tradedToday: false });
        const id2 = w2.arm([leaf('bookRatio', { cmp: 'gte', ratio: 0.1, holdSec: 0 })]);
        w2.book([[100, 5]], [[101, 5]]);
        expect(w2.prepare(id2)).toEqual([]);
        expect(w2.plan(id2).reason).toBe('noTradeToday');
    });

    it('13:25 起：市價出場改跌停限價 ROD；市價或 IOC 進場先問', () => {
        const { w, id } = triggered({ price: { kind: 'market' }, tif: 'IOC' }, at('13:26'));
        w.prepare(id);
        expect(orderOf(w, id)).toMatchObject({ priceType: 'LMT', price: 90, tif: 'ROD' });
        const e = new World(at('13:26'));
        const eid = e.armEntry([stop()], { tif: 'IOC' });
        e.trade(95);
        expect(e.prepare(eid)).toEqual([]);
        expect(e.plan(eid).reason).toBe('marketClosed');
    });

    it('prepare 後跨過 13:25 的市價單不送出', () => {
        const { w, id } = triggered({ price: { kind: 'market' } }, at('13:24:59'));
        const [key] = w.prepare(id);
        expect(orderOf(w, id).priceType).toBe('MKT');
        w.now = at('13:25:01');
        expect(w.start(key!)).toMatchObject({ ok: false, reason: 'marketClosed' });
    });

    it('prepare 後已收盤：不送出，需要確認並延到下一個交易日', () => {
        const { w, id } = triggered({}, at('13:29:59'));
        const [key] = w.prepare(id);
        w.now = at('13:30');
        expect(w.start(key!)).toMatchObject({ ok: false, reason: 'closingTrade' });
        expect(w.plan(id).askUntil).toBeGreaterThan(at('23:59'));
    });
});

describe('出價', () => {
    const priced = (action: Partial<Action>, facts = {}) => {
        const { w, id } = triggered(action);
        w.prepare(id, { contract: w.facts(facts) });
        return orderOf(w, id);
    };
    it('相對價位、固定價、停板價', () => {
        expect(priced({ price: { kind: 'limitOffset', base: 'trigger', ticks: -3 } })).toMatchObject({ priceType: 'LMT', price: 94.7 });
        expect(priced({ price: { kind: 'limitOffset', base: 'bid1', ticks: 0 } }, { bid1: 94.9 }).price).toBe(94.9);
        expect(priced({ price: { kind: 'limitOffset', base: 'trigger', ticks: -200 } }).price).toBe(90);
        expect(priced({ price: { kind: 'fixed', price: 80 } }).price).toBe(90);
        expect(priced({ price: { kind: 'market' } })).toMatchObject({ priceType: 'MKT', price: 0 });
    });

    it('賣出固定價高於漲停：先問，不替使用者改價', () => {
        const { w, id } = triggered({ price: { kind: 'fixed', price: 120 } });
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id).reason).toBe('guardExceeded');
    });

    it('進場超出觸發價 ±2%：先問；使用者確認後以報價送出', () => {
        const w = new World();
        const id = w.armEntry([rise()]);
        expect(w.plan(id).action.guard).toEqual({ min: 103, max: 107 });
        w.trade(108);
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id)).toMatchObject({ status: 'needsConfirm', reason: 'guardExceeded' });
        const [key] = w.confirm(id);
        expect(orderOf(w, id)).toMatchObject({ price: 108, quantity: 1 });
        expect(w.start(key!).ok).toBe(true);
        w.expectReplayEqual();
    });

    it('觸發後價格跑掉：prepare 與 startDispatch 都會擋', () => {
        const w = new World();
        const id = w.armEntry([rise()]);
        w.trade(105);
        expect(w.prepare(id, { contract: w.facts({ last: 107.5 }) })).toEqual([]);
        expect(w.plan(id).reason).toBe('guardExceeded');
        const b = w.armEntry([rise()]);
        w.trade(105);
        const [key] = w.prepare(b);
        expect(w.start(key!, { contract: w.facts({ last: 107.5 }) })).toMatchObject({ ok: false, reason: 'guardExceeded' });
    });

    it('出場護欄由使用者收窄時才會擋', () => {
        const { w, id } = triggered({ guard: { min: 94, max: null } }, at('10:00'), 93);
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id).reason).toBe('guardExceeded');
    });
});

describe('上限', () => {
    const limited = (patch: object, entry = false, before?: (w: World) => void) => {
        const w = new World();
        before?.(w);
        const id = entry ? w.armEntry([stop()]) : w.arm([stop()]);
        w.trade(95);
        w.prepare(id, { limits: { ...DEFAULT_LIMITS, ...patch } });
        return w.plan(id).reason;
    };
    const send = (w: World, n: number, entry = false) => {
        for (let i = 0; i < n; i++) {
            const id = entry ? w.armEntry([stop()]) : w.arm([stop()]);
            w.trade(95);
            w.accept(w.send(id), `o${i}`);
        }
    };
    it('每筆金額、每日筆數與金額、同商品 60 秒內筆數', () => {
        expect(limited({ amountPerOrder: 94_000 }, true)).toBe('limitReached');
        // 出場已受庫存與張數限制：金額上限不可擋下停損（例如 1 張就超過 100 萬元的股票）
        expect(limited({ amountPerOrder: 94_000 })).toBeNull();
        expect(limited({ entriesPerDay: 1 }, true, w => send(w, 1, true))).toBe('limitReached');
        expect(limited({ entryAmountPerDay: 150_000 }, true, w => send(w, 1, true))).toBe('limitReached');
        expect(limited({ exitsPerDay: 1 }, false, w => send(w, 1))).toBe('limitReached');
        expect(limited({ sendsPerSymbolPerMinute: 3 }, false, w => send(w, 3))).toBe('limitReached');
        expect(limited({ sendsPerSymbolPerMinute: 3 }, false, w => { send(w, 3); w.now += 61_000; })).toBeNull();
    });

    it('全部可賣超過每筆張數上限：先問，確認也不能超過', () => {
        const w = new World();
        const id = w.arm([stop()], { quantity: 'allClosable' });
        w.positions(12_000);
        w.trade(95);
        expect(w.prepare(id)).toEqual([]);
        expect(w.plan(id).reason).toBe('limitReached');
        expect(core.buildOffer(w.state, id, w.ctx())).toMatchObject({ ok: false, code: 'LIMIT_EXCEEDED' });
    });
});

describe('確認報價', () => {
    const asking = () => {
        const w = new World();
        const id = w.arm([stop()], { quantity: 2, price: { kind: 'limitOffset', base: 'last', ticks: 0 } }, { onFire: 'ask' });
        w.trade(95);
        return { w, id };
    };
    it('沒有報價、版本不同、逾時、價格超出範圍、instance 不同、數量不足：不送，維持需要確認', () => {
        const cases: [string, (w: World, id: string) => object][] = [
            ['沒有報價', () => ({ confirmed: null })],
            ['版本', (w, id) => ({ confirmed: { ...w.offer(id), rev: 99 } })],
            ['方向', (w, id) => { const o = w.offer(id); return { confirmed: { ...o, orders: [{ ...o.orders[0]!, side: 'Buy' as const }] } }; }],
            ['instance', (w, id) => ({ confirmed: { ...w.offer(id), instanceId: 'i0' } })],
            ['逾時', (w, id) => { const confirmed = w.offer(id); w.now += 30_001; return { confirmed, now: w.now, gates: { ...w.gates, infoCheckedAt: w.now } }; }],
            ['價格', (w, id) => ({ confirmed: w.offer(id), contract: w.facts({ last: 93 }) })],
            ['數量', (w, id) => ({ confirmed: w.offer(id), positions: w.snapshot(1000) })],
        ];
        for (const [name, patch] of cases) {
            const { w, id } = asking();
            const facts = patch(w, id);
            w.command({ op: 'confirm', planId: id });
            expect(w.prepare(id, facts), name).toEqual([]);
            expect(w.plan(id).status, name).toBe('needsConfirm');
            expect(w.intents(id), name).toEqual([]);
        }
    });

    it('報價只能用一次；全部暫停時不能確認', () => {
        const { w, id } = asking();
        const confirmed = w.offer(id);
        expect(confirmed).toMatchObject({ orders: [{ price: 95, quantity: 2 }], priceRange: { min: 94.1, max: 95.9 }, expiresAt: w.now + 30_000 });
        w.command({ op: 'confirm', planId: id });
        w.command({ op: 'confirm', planId: id });
        expect(w.effects.filter(e => e.type === 'prepare')).toHaveLength(1);
        expect(w.prepare(id, { confirmed })).toHaveLength(1);
        expect(w.prepare(id, { confirmed })).toEqual([]);
        const b = asking();
        b.w.command({ op: 'pauseAll', reason: 'userPaused' });
        expect(b.w.plan(b.id).status).toBe('needsConfirm');
        b.w.command({ op: 'confirm', planId: b.id });
        expect(b.w.effects.some(e => e.type === 'prepare')).toBe(false);
        expect(core.buildOffer(b.w.state, b.id, b.w.ctx())).toMatchObject({ ok: false, code: 'BAD_STATE' });
    });

    it('不能報價的原因', () => {
        const { w, id } = asking();
        const code = (patch: object) => { const r = core.buildOffer(w.state, id, w.ctx(patch)); return r.ok ? null : r.code; };
        const g = w.ctx().gates;
        expect(code({ gates: { ...g, env: 'production' } })).toBe('ENV_MISMATCH');
        expect(code({ gates: { ...g, safeMode: true } })).toBe('SAFE_MODE');
        expect(code({ contracts: [] })).toBe('FEED_UNAVAILABLE');
        expect(code({ positions: w.snapshot(500) })).toBe('INSUFFICIENT_POSITION');
        expect(core.buildOffer(w.state, 'constructor', w.ctx())).toMatchObject({ code: 'NOT_FOUND' });
    });
});
