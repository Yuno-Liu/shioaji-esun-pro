// 以固定種子的亂數事件序列，對照一個假券商的真實狀態，驗證絕不能錯的規則。

import { describe, expect, it } from 'vitest';
import { core } from './index';
import type { CoreEffect, DispatchOutcome, Leaf, OrderRow, PositionSnapshot } from './model';
import { ACCOUNT, at, leaf, prepares, World } from './test-kit';

function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

interface Real { id: string; tag: string | null; side: 'Buy' | 'Sell'; price: number; quantity: number; filled: number; cancelled: number; dead: boolean; refused?: boolean; placedAt: number }

const DAYS = ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29'];

class Sim {
    readonly w = new World(at('09:30'));
    readonly rnd: () => number;
    /** 券商真實狀態 */
    shares: number;
    history: { at: number; shares: number }[] = [];
    real: Real[] = [];
    price = 100;
    ids: string[] = [];
    /** 依 intentKey 記錄券商實際收到幾次 */
    received = new Map<string, number>();
    confirms = new Map<string, number>();
    autoSends = new Map<string, number>();
    seq = 0;
    openGaps: { kind: 'stream' | 'subscription' | 'maintenance'; from: number }[] = [];
    listDirty = true;
    readonly listLag: number;
    readonly keepsTag: boolean;
    entryBlocked = false;
    stats = { sent: 0, unknown: 0, restarts: 0, sold: 0, cancels: 0, blocked: 0, unfilled: 0, resold: 0, nights: 0, lost: 0 };
    day = 0;

    constructor(seed: number) {
        this.rnd = mulberry32(seed);
        this.listLag = this.pick([0, 3000, 20_000]);
        this.keepsTag = this.chance(0.7);
        this.shares = (2 + Math.floor(this.rnd() * 9)) * 1000 + (this.chance(0.3) ? 500 : 0);
        this.mark();
        this.w.positions(this.shares);
    }
    chance(p: number): boolean { return this.rnd() < p; }
    pick<T>(xs: readonly T[]): T { return xs[Math.floor(this.rnd() * xs.length)]!; }
    mark(): void { this.history.push({ at: this.w.now, shares: this.shares }); }

    /** 券商最多延遲 0.5 秒才反映成交 */
    snapshot(): PositionSnapshot[] {
        const as = this.w.now - Math.floor(this.rnd() * 500);
        const seen = this.history.filter(h => h.at <= as).at(-1) ?? this.history[0]!;
        return this.w.snapshot(seen.shares);
    }
    /** 引擎的委託可能晚幾秒才出現在清單，清單也可能不保留標記 */
    rows(): OrderRow[] {
        // 換日後清單只剩當天的委託
        return this.real.filter(o => o.placedAt >= at('00:00', DAYS[this.day]) && (o.tag === null || this.w.now - o.placedAt >= this.listLag)).map(o => this.w.row({
            ordno: o.id, tag: this.keepsTag ? o.tag : null, side: o.side, price: o.price, quantity: o.quantity, filled: o.filled, cancelled: o.cancelled,
            terminal: o.dead || o.filled + o.cancelled >= o.quantity, placedAt: o.placedAt,
        }));
    }
    working(): number {
        return this.real.filter(o => o.side === 'Sell' && !o.dead).reduce((s, o) => s + (o.quantity - o.filled - o.cancelled) * 1000, 0);
    }

    fill(o: Real, n: number, reported: boolean): void {
        o.filled += n;
        this.shares += (o.side === 'Buy' ? 1 : -1) * n * 1000;
        if (o.side === 'Sell') this.stats.sold += n;
        expect(this.shares, '實際庫存不可為負').toBeGreaterThanOrEqual(0);
        this.mark();
        this.listDirty = true;
        const send = () => this.w.report({
            eventId: null, instanceId: this.w.instanceId, accountKey: ACCOUNT.key, kind: 'deal', tag: this.chance(0.5) ? o.tag : null, ref: this.w.ref(o.id),
            fill: { exchangeSeq: `${o.id}-${o.filled}`, quantity: n, price: this.price, at: this.w.now },
        });
        if (reported) {
            send();
            if (this.chance(0.2)) send();
        }
    }

    leaves(exit: boolean): Leaf[] {
        const p = this.price;
        const near = Math.round(p + this.pick([-3, -2, -1, 0, 1, 2]));
        const all: (() => Leaf)[] = [
            () => leaf('price', { mode: exit ? 'touchLte' : 'touchGte', price: near }),
            () => leaf('price', { mode: exit ? 'crossDown' : 'crossUp', price: near }),
            () => leaf('dayVolume', { volume: 1000 + this.seq * 5 }),
            () => leaf('dayExtreme', { extreme: exit ? 'low' : 'high' }, 5),
            () => leaf('bookLevel', { book: 'bid', price: near, cmp: this.pick(['gte', 'lte']), volume: 30, holdSec: this.pick([0, 3]) }),
            () => leaf('bookDrop', { book: 'bid', price: near, dropPct: 40, windowSec: 20, minBase: 10 }, 5),
            () => leaf('changePct', { cmp: exit ? 'lte' : 'gte', pct: near - 100 }),
        ];
        return this.chance(0.3) ? [this.pick(all)(), this.pick(all)()] : [this.pick(all)()];
    }

    arm(): void {
        const exit = this.chance(0.7);
        const lots = Math.floor((core.closable(this.w.state, this.w.snapshot()[0]!.position, this.w.now).available ?? 0) / 1000);
        if (this.ids.length > 25 || (exit && lots < 1)) return;
        this.w.held = this.shares;
        const quantity = exit ? this.pick([1, Math.min(lots, 3), lots > 10 ? 1 : 'allClosable'] as const) : 1;
        const draft = { onFire: this.chance(0.1) ? 'ask' : 'send' } as const;
        try {
            this.ids.push(exit ? this.w.arm(this.leaves(true), { quantity, price: { kind: this.pick(['limitDown', 'market']) } }, draft) : this.w.armEntry(this.leaves(false), { price: { kind: 'limitUp' } }, draft));
        } catch (e) {
            expect(String(e)).toMatch(/INSUFFICIENT_POSITION|LIMIT_EXCEEDED/);
        }
    }

    /** 伺服器的送單流程：讀取、prepare、startDispatch、finalCheck、送出；每一步都可能當機 */
    server(planId: string, confirmed: boolean): void {
        const { w } = this;
        const offer = confirmed ? core.buildOffer(w.state, planId, w.ctx({ orders: this.rows(), positions: this.snapshot(), contracts: [w.facts({ last: this.price })] })) : null;
        if (confirmed) {
            if (!offer?.ok) return;
            this.confirms.set(planId, (this.confirms.get(planId) ?? 0) + 1);
            w.command({ op: 'confirm', planId });
            if (this.chance(0.1)) return;
        }
        // 讀取期間的競態
        const race = this.rnd();
        if (race < 0.04) w.command({ op: 'pause', planId });
        else if (race < 0.08) w.command({ op: 'cancel', planId });
        else if (race < 0.1) w.command({ op: 'pauseAll', reason: 'riskLocked' });
        if (this.chance(0.05)) return;
        w.now += Math.floor(this.rnd() * 300);
        const readable = this.chance(0.9);
        const keys = w.prepare(planId, {
            orders: readable || this.listDirty ? this.rows() : null, positions: readable ? this.snapshot() : null, contract: w.facts({ last: this.price }),
            confirmed: offer?.ok ? { ...offer.offer, confirmDigest: 'd' } : null,
        });
        this.listDirty = false;
        for (const key of keys) {
            if (this.chance(0.05)) return this.crash();
            if (this.chance(0.05)) w.command({ op: this.pick(['pause', 'cancel']), planId });
            const s = w.start(key, { contract: w.facts({ last: this.price }) });
            if (!s.ok) continue;
            if (this.chance(0.05)) return this.crash();
            if (this.chance(0.03)) w.command({ op: 'pauseAll', reason: 'userPaused' });
            const stop = core.finalCheck(w.state, key, w.gates);
            if (stop) {
                w.result(key, { status: 'notSent', code: stop, message: '', ref: null });
                continue;
            }
            this.broker(key, confirmed);
        }
    }

    broker(key: string, confirmed: boolean): void {
        const { w } = this;
        const i = w.state.engine.intents[key]!;
        this.stats.sent += 1;
        expect(this.received.get(key), `${key} 重複送出`).toBeUndefined();
        this.received.set(key, 1);
        if (!confirmed) {
            expect(this.autoSends.get(i.planId), `${i.planId} 自動送出兩次`).toBeUndefined();
            this.autoSends.set(i.planId, 1);
        }
        expect(w.gates.env).toBe('simulation');
        expect(w.state.engine.pausedAll.on).toBe(false);
        if (i.order.side === 'Buy') expect(this.entryBlocked, '當日虧損上限後不可進場').toBe(false);
        // 未成交後再確認：加上先前成交的，不可超過原本要賣的數量
        const { quantity } = w.plan(i.planId).action;
        const target = quantity === 'allClosable' ? w.intents(i.planId).find(x => x.dispatch === 'accepted')?.order.quantity : quantity;
        if (target !== undefined && i.order.side === 'Sell') {
            const done = this.real.filter(o => o.tag !== null && w.intents(i.planId).some(x => x.tag === o.tag)).reduce((s, o) => s + o.filled, 0);
            expect(done + i.order.quantity, `${key} 超過原本要賣的數量`).toBeLessThanOrEqual(target);
            if (done > 0) this.stats.resold += 1;
        }
        // 同一個條件還有不明或在場上的委託時不可再送
        for (const other of w.intents(i.planId)) if (other.key !== key) expect(['notSent', 'refused', 'accepted']).toContain(other.dispatch);
        if (i.order.side === 'Sell') {
            expect(i.order.quantity * 1000, `${key} 超過可賣庫存`).toBeLessThanOrEqual(this.shares - this.working());
        }

        const roll = this.rnd();
        const place = (): Real => {
            const o: Real = { id: `n${this.seq++}`, tag: i.tag, side: i.order.side, price: i.order.price, quantity: i.order.quantity, filled: 0, cancelled: 0, dead: false, placedAt: w.now };
            this.real.push(o);
            this.listDirty = true;
            return o;
        };
        const outcome = (status: 'refused' | 'notSent' | 'unknown'): DispatchOutcome => ({ status, code: 'x', message: '', ref: null });
        if (roll < 0.1) {
            // 被拒的委託常留在清單裡，回報也可能比回應早到
            const o = this.chance(0.6) ? place() : null;
            if (o) o.dead = o.refused = true;
            const report = () => { if (o) w.report({ eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'refused', tag: o.tag, ref: w.ref(o.id), fill: null }); };
            const early = this.chance(0.3);
            if (early) report();
            w.result(key, outcome('refused'));
            if (!early && this.chance(0.3)) report();
            return;
        }
        if (roll < 0.18) return void w.result(key, outcome('notSent'));
        if (roll < 0.35) {
            this.stats.unknown += 1;
            if (this.chance(0.6)) {
                const o = place();
                if (this.chance(0.5)) this.fill(o, 1, this.chance(0.5));
            }
            if (this.chance(0.3)) return this.crash();
            return void w.result(key, outcome('unknown'));
        }
        const o = place();
        // 早到的回報
        if (this.chance(0.3)) this.fill(o, 1, true);
        w.result(key, { status: 'accepted', ref: w.ref(o.id), reserved: false, instanceId: w.instanceId });
    }

    /** 使用者從條件單頁刪單；結果可能是成功、拒絕、不明或沒有送出，期間也可能成交 */
    cancelOrder(): void {
        const { w } = this;
        const live = Object.values(w.state.engine.intents).filter(i => i.dispatch === 'accepted' && !i.progress.terminal);
        if (!live.length) return;
        const i = this.pick(live);
        const effect = w.command({ op: 'cancelOrder', intentKey: i.key }).find(e => e.type === 'cancelOrder');
        if (effect?.type !== 'cancelOrder') return;
        const { cancelKey } = effect;
        const status = (s: 'dispatchStarted' | 'accepted' | 'refused' | 'unknown' | 'notSent') => w.step({ type: 'cancelProgress', now: w.now, cancelKey, status: s });
        if (this.chance(0.1)) return void status('notSent');
        status('dispatchStarted');
        this.stats.cancels += 1;
        const o = this.real.find(r => r.tag === i.tag)!;
        const open = () => o.quantity - o.filled - o.cancelled;
        if (open() > 0 && this.chance(0.2)) this.fill(o, 1, this.chance(0.7));
        const roll = this.rnd();
        if (roll < 0.6 || roll >= 0.85) {
            o.cancelled += open();
            this.listDirty = true;
        }
        if (this.chance(0.05)) return this.crash();
        status(roll < 0.6 ? 'accepted' : roll < 0.85 ? 'refused' : 'unknown');
        if (o.cancelled > 0 && this.chance(0.6)) w.report({ eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'cancel', tag: o.tag, ref: w.ref(o.id), fill: null });
    }

    browser(): void {
        this.entryBlocked = !this.entryBlocked;
        this.stats.blocked += 1;
        this.w.command({ op: 'browser', digest: { clientId: `desktop-${'a'.repeat(32)}`, label: '', locked: false, entryBlocked: this.entryBlocked, exits: [], receivedAt: this.w.now, leaseUntil: this.w.now + 90_000 } });
    }

    /** 這裡判定為沒有送出或被拒的都是事實：不可變成已接受，也不可出現「後來出現」的提醒 */
    checkJudged(): void {
        for (const i of Object.values(this.w.state.engine.intents)) {
            const o = this.real.find(r => r.tag === i.tag);
            if (!o || o.refused) expect(i.dispatch, `${i.key} 沒有成立的委託`).not.toBe('accepted');
        }
        for (const id of this.ids) {
            // 進場單推定失效、成交多少沒有交代時才提醒
            const alert = this.w.plan(id)?.alert ?? null;
            const lost = this.w.intents(id).some(i => i.intent === 'entry' && i.dispatch === 'accepted' && i.progress.terminalKind === 'expired');
            if (alert !== 'unknownOutcome' || !lost) expect(alert, `${id} 假的提醒`).toBeNull();
        }
    }

    /** 重啟：完整 journal，或最後一批只寫到一半（該批的動作還沒執行） */
    crash(): void {
        this.stats.restarts += 1;
        this.w.orders = this.rows();
        this.w.held = this.shares;
        this.openGaps = [];
        this.w.expectReplayEqual();
        this.w.restart({ snapshot: this.chance(0.3) });
        this.listDirty = false;
    }
    tornWrite(): void {
        const { w } = this;
        const before = w.journal.length;
        const kept = w.state;
        const r = core.step(kept, { type: 'command', now: w.now, command: { op: this.pick(['pauseAll', 'resumeAll']), reason: 'userPaused' } });
        w.commit(r);
        const wrote = w.journal.length - before;
        w.orders = this.rows();
        w.held = this.shares;
        this.openGaps = [];
        this.stats.restarts += 1;
        w.restart({ upTo: before + Math.floor(this.rnd() * (wrote + 1)) });
        this.listDirty = false;
    }

    act(): void {
        const { w } = this;
        w.now += Math.floor(this.rnd() * 4000);
        w.sendGates();
        let effects: CoreEffect[] = [];
        const roll = this.rnd();
        if (roll < 0.35) {
            this.price = Math.max(92, Math.min(108, this.price + this.pick([-2, -1, -1, 0, 1, 1, 2])));
            this.seq += 1;
            if (this.chance(0.1)) {
                expect(prepares(w.trade(this.price, { simulated: true })), '試撮不可觸發').toEqual([]);
                w.trade(this.price, { total: 1000 + this.seq * 5 });
            } else effects = w.trade(this.price, { total: 1000 + this.seq * 5, high: Math.max(this.price, w.last ?? 0), low: Math.min(this.price, w.last ?? 999) });
        } else if (roll < 0.5) {
            const v = () => 1 + Math.floor(this.rnd() * 60);
            effects = w.book([0, 1, 2, 3, 4].map(k => [this.price - k, v()]), [1, 2, 3, 4, 5].map(k => [this.price + k, v()]), this.chance(0.05));
        } else if (roll < 0.56) effects = w.verified(this.chance(0.5));
        else if (roll < 0.62) effects = w.tick(1);
        else if (roll < 0.7) this.arm();
        else if (roll < 0.76) {
            const live = this.real.filter(o => !o.dead && o.filled + o.cancelled < o.quantity);
            if (live.length) this.fill(this.pick(live), 1, this.chance(0.7));
        } else if (roll < 0.79) {
            const live = this.real.filter(o => !o.dead && o.filled + o.cancelled < o.quantity);
            const o = live.length ? this.pick(live) : null;
            if (o) {
                o.cancelled = o.quantity - o.filled;
                this.listDirty = true;
                if (this.chance(0.7)) w.report({ eventId: null, instanceId: w.instanceId, accountKey: ACCOUNT.key, kind: 'cancel', tag: o.tag, ref: w.ref(o.id), fill: null });
            }
        } else if (roll < 0.83) { w.orderList(this.rows()); this.listDirty = false; }
        else if (roll < 0.86) w.step({ type: 'positions', now: w.now, snapshots: this.snapshot() });
        else if (roll < 0.88) {
            // 手動賣單：券商只收得下實際可賣的量
            const free = Math.floor((this.shares - this.working()) / 1000);
            if (free > 0) {
                this.real.push({ id: `m${this.seq++}`, tag: null, side: 'Sell', price: 108, quantity: 1, filled: 0, cancelled: 0, dead: false, placedAt: w.now });
                this.listDirty = true;
            }
        } else if (roll < 0.9) {
            const kind = this.pick(['stream', 'subscription', 'maintenance'] as const);
            this.openGaps.push({ kind, from: w.now });
            w.gapOpen(kind);
        } else if (roll < 0.94) for (const g of this.openGaps.splice(0)) effects = [...effects, ...w.gapClose(g.kind, g.from)];
        else if (roll < 0.95) w.command({ op: 'pauseAll', reason: 'userPaused' });
        else if (roll < 0.97) effects = w.command({ op: 'resumeAll', reason: 'userPaused' });
        else if (roll < 0.975) { w.sendGates({ env: this.pick([null, 'production']) }); w.sendGates({ env: 'simulation' }); }
        else if (roll < 0.985) this.crash();
        else if (roll < 0.99) this.tornWrite();
        else if (this.ids.length) effects = w.command({ op: this.pick(['pause', 'resume', 'cancel']), planId: this.pick(this.ids) });

        for (const id of prepares(effects)) this.server(id, false);
        if (this.chance(0.15)) {
            const asking = this.ids.filter(id => w.plan(id)?.status === 'needsConfirm');
            if (asking.length) {
                const id = this.pick(asking);
                if (w.plan(id).reason === 'exitUnfilled') this.stats.unfilled += 1;
                this.server(id, true);
            }
        }
        if (this.chance(0.05)) this.resolveUnknown();
        if (this.chance(0.05)) this.cancelOrder();
        if (this.chance(0.02)) this.browser();
        // 多挑引擎有委託在場上的時候
        if (this.chance(this.real.some(o => o.tag !== null && !o.dead && o.filled + o.cancelled < o.quantity) ? 0.02 : 0.004)) this.night();
        this.checkJudged();
        for (const i of Object.values(w.state.engine.intents)) if (i.planId && !this.ids.includes(i.planId)) this.ids.push(i.planId);
    }

    /** 委託在場上時電腦睡到隔天：成交回報全部漏失。收盤後可能醒來對帳過，也可能沒有 */
    night(): void {
        const { w } = this;
        if (this.day + 1 >= DAYS.length) return;
        this.stats.nights += 1;
        const before = w.now;
        const stale = this.rows();
        for (const o of this.real.filter(r => !r.dead)) {
            const open = o.quantity - o.filled - o.cancelled;
            const n = Math.floor(this.rnd() * (open + 1));
            if (n <= 0) continue;
            if (o.tag !== null) this.stats.lost += 1;
            this.fill(o, n, false);
        }
        const awake = this.rnd();
        if (awake < 0.6) {
            w.now = at('14:31', DAYS[this.day]);
            w.tick(0);
            if (awake < 0.2) w.orderList(stale);
            else if (awake < 0.4) w.orderList(this.rows(), true);
            else {
                for (const o of this.real.filter(r => !r.dead)) o.cancelled = o.quantity - o.filled;
                w.orderList(this.rows(), this.chance(0.5));
            }
            if (this.chance(0.5)) w.goto(at('14:40', DAYS[this.day]));
        }
        // 隔天舊委託全部失效
        for (const o of this.real) o.dead = true;
        this.day += 1;
        const day = DAYS[this.day]!;
        w.now = at('09:30', day);
        this.entryBlocked = false;
        this.listDirty = false;
        w.sendGates();
        w.sendSession({ tradingDay: day });
        w.gapOpen('sleep', before);
        w.gapClose('sleep', before);
        w.tick(1_000);
        w.orderList(this.rows());
        this.mark();
        // 伺服器從 08:30 起定期讀庫存
        w.positions(this.shares);
    }

    /** 使用者照實結案 */
    resolveUnknown(): void {
        const { w } = this;
        for (const i of Object.values(w.state.engine.intents).filter(x => x.dispatch === 'unknown')) {
            const o = this.real.find(r => r.tag === i.tag);
            if (!o) w.command({ op: 'resolve', intentKey: i.key, decision: { result: 'notSent' } });
            else if (core.candidates(w.state, i.planId).some(r => r.ref.ordno === o.id)) w.command({ op: 'resolve', intentKey: i.key, decision: { result: 'found', tradeId: `t-${o.id}` } });
        }
    }
}

describe('亂數事件序列', () => {
    it('自動最多送一次、不明不重送、賣出不超過庫存、試撮不觸發、重播等價', () => {
        const total = { sent: 0, unknown: 0, restarts: 0, sold: 0, cancels: 0, blocked: 0, unfilled: 0, resold: 0, nights: 0, lost: 0 };
        for (let seed = 1; seed <= 150; seed++) {
            const sim = new Sim(seed);
            try {
                for (let n = 0; n < 300; n++) sim.act();
                sim.w.expectReplayEqual();
            } catch (e) {
                throw new Error(`種子 ${seed}：${e instanceof Error ? e.message : String(e)}`, { cause: e });
            }
            for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += sim.stats[k];
        }
        // 確認情境真的有發生，不是空跑
        expect(total.sent).toBeGreaterThan(500);
        expect(total.unknown).toBeGreaterThan(50);
        expect(total.restarts).toBeGreaterThan(200);
        expect(total.sold).toBeGreaterThan(200);
        expect(total.cancels).toBeGreaterThan(50);
        expect(total.blocked).toBeGreaterThan(200);
        expect(total.unfilled).toBeGreaterThan(50);
        expect(total.resold).toBeGreaterThan(3);
        expect(total.nights).toBeGreaterThan(100);
        expect(total.lost).toBeGreaterThan(50);
        if (process.env.COND_STATS) throw new Error(JSON.stringify(total));
    }, 60_000);
});
