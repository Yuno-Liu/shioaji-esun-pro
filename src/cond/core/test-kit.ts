// src/cond/core/test-kit.ts — fork：核心測試用的小型伺服器替身（只供 *.test.ts 使用）。
//
// 依 contract.ts 的約定落盤：每個事件一筆紀錄、seq 連續、at 等於該次呼叫的 now。

import { expect } from 'vitest';
import { core, type Runtime } from './index';
import type { ContractFacts, CoreResult, CoreState, DraftContext, PrepareFacts } from './contract';
import type {
    Action, BookLevel, ConfirmOffer, ContractRef, CoreCommand, CoreEffect, CoreInput, DispatchOutcome, EngineState, FeedGap, Gates, JournalBody,
    JournalRecord, Leaf, LeafKind, LeafParams, OrderReport, OrderRow, Plan, PlanInput, PositionKey, PositionSnapshot, SendIntent, SessionInfo,
} from './model';
import { DEFAULT_LIMITS, FIRST_BATCH_FEATURES, SCHEMA_VERSION } from './model';
import { instantOf, minuteOfDay, STOCK_GRACE, stockDayEnd, taipeiDate } from './time';

export const DAY = '2026-12-23';
export const NEXT_DAY = '2026-12-24';
export const at = (hm: string, day = DAY): number => {
    const [h, m, s = 0] = hm.split(':').map(Number) as [number, number, number?];
    return instantOf(day, h * 60 + m) + s * 1000;
};

export const TSMC: ContractRef = { securityType: 'STK', exchange: 'TSE', code: '2330', targetCode: null, name: '台積電' };
export const CHEAP: ContractRef = { securityType: 'STK', exchange: 'TSE', code: '2002', targetCode: null, name: '中鋼' };
export const ACCOUNT = { broker: 'sinopac', kind: 'S', key: 'acc-1', mask: '567' } as const;
export const POSITION: PositionKey = { env: 'simulation', accountKey: 'acc-1', code: '2330', cond: 'Cash', exitSide: 'Sell' };

let leafSeq = 0;
export function leaf<K extends LeafKind>(kind: K, params: LeafParams[K], latchSec = 0, contract = TSMC): Leaf {
    leafSeq += 1;
    return { id: `l${leafSeq}`, kind, contract, params, latchSec } as Leaf;
}

export const EXIT: Action = {
    side: 'Sell', intent: 'exit', lot: 'Common', quantity: 1, cond: 'Cash', daytradeShort: false,
    price: { kind: 'limitDown' }, tif: 'ROD', guard: { min: null, max: null },
};
export const ENTRY: Action = { ...EXIT, side: 'Buy', intent: 'entry', price: { kind: 'limitOffset', base: 'trigger', ticks: 0 } };

export const planInput = (all: Leaf[], action: Partial<Action> = {}, more: Partial<PlanInput> = {}): PlanInput => ({
    accountKey: ACCOUNT.key, contract: TSMC, rule: { all }, onFire: 'send', action: { ...EXIT, ...action }, validity: { kind: 'today' }, protect: null, note: '', ...more,
});

export class World {
    state: CoreState<Runtime> = core.initial();
    journal: JournalRecord[] = [];
    effects: CoreEffect[] = [];
    now: number;
    epoch = 1;
    instanceId = 'i1';
    gates: Gates;
    session: SessionInfo;
    last: number | null = 100;
    /** 當天最後成交；goto 到收盤後會當成快照讀到的收盤 */
    close: { date: string; price: number } | null = null;
    held = 10_000;
    orders: OrderRow[] = [];
    private seq = 0;

    constructor(start = at('10:00')) {
        this.now = start;
        this.gates = {
            epoch: 1, pausedAll: false, safeMode: false, send: 'simulation', env: 'simulation', instanceId: 'i1', infoCheckedAt: start, webReachable: true, clockSkewMs: 0,
        };
        this.session = { tradingDay: taipeiDate(start), reference: 100, limitUp: 110, limitDown: 90, referenceCheck: 'ok', tradedToday: true, phase: 'continuous', suspended: false };
        this.sendGates();
        this.sendSession();
        this.positions();
        this.orderList();
    }

    // ── 落盤 ──
    commit<T extends CoreResult<Runtime>>(r: T): T {
        this.state = r.state;
        for (const e of r.effects) {
            this.effects.push(e);
            if (e.type === 'journal') for (const body of e.events) this.record(body);
        }
        return r;
    }
    private record(body: JournalBody): void {
        this.seq += 1;
        this.journal.push(JSON.parse(JSON.stringify({ v: SCHEMA_VERSION, seq: this.seq, epoch: this.epoch, at: this.now, body, crc: '' })) as JournalRecord);
    }
    replay(upTo = this.journal.length): CoreState<Runtime> {
        return this.journal.slice(0, upTo).reduce((s, r) => core.applyJournal(s, r), core.initial());
    }
    expectReplayEqual(): void { expect(this.replay().engine).toEqual(this.state.engine); }

    /** 引擎重啟：只剩 journal；upTo 模擬寫到一半 */
    restart(opts: { snapshot?: boolean; upTo?: number; reopen?: boolean } = {}): void {
        if (opts.upTo !== undefined) {
            this.journal = this.journal.slice(0, opts.upTo);
            this.seq = this.journal.length;
        }
        this.state = opts.snapshot ? core.restore(JSON.parse(JSON.stringify(this.state.engine)) as EngineState) : this.replay();
        this.epoch += 1;
        this.gates = { ...this.gates, epoch: this.epoch };
        this.commit(core.recover(this.state, this.now));
        this.sendGates();
        this.sendSession();
        this.positions();
        this.orderList();
        if (opts.reopen !== false) this.gapClose('restart', this.now);
    }

    // ── 輸入 ──
    step(input: CoreInput): CoreEffect[] { return this.commit(core.step(this.state, input)).effects; }
    command(command: CoreCommand): CoreEffect[] { return this.step({ type: 'command', now: this.now, command }); }
    sendGates(patch: Partial<Gates> = {}): CoreEffect[] {
        this.gates = { ...this.gates, infoCheckedAt: this.now, ...patch };
        return this.step({ type: 'gates', now: this.now, gates: this.gates });
    }
    sendSession(patch: Partial<SessionInfo> = {}, contract = TSMC): CoreEffect[] {
        this.session = { ...this.session, ...patch };
        return this.step({ type: 'session', now: this.now, contract, info: this.session });
    }
    snapshot(quantity = this.held, startedAt = this.now): PositionSnapshot[] {
        return [{ position: POSITION, quantity, cost: 100, queryStartedAt: startedAt, receivedAt: this.now }];
    }
    positions(quantity = this.held, startedAt = this.now): CoreEffect[] {
        this.held = quantity;
        return this.step({ type: 'positions', now: this.now, snapshots: this.snapshot(quantity, startedAt) });
    }
    orderList(rows = this.orders, refreshed = false): CoreEffect[] {
        this.orders = rows;
        return this.step({ type: 'orderList', now: this.now, instanceId: this.instanceId, refreshed, rows });
    }
    tick(ms: number): CoreEffect[] {
        this.now += ms;
        return this.step({ type: 'clock', now: this.now });
    }
    /** 到某一時刻，期間沒有任何事件；核對過行情仍連續 */
    goto(time: number): CoreEffect[] {
        this.now = time;
        const close = this.close?.date === taipeiDate(time) && minuteOfDay(time) >= STOCK_GRACE ? this.sendSession({ close: this.close }) : [];
        return [...this.verified(), ...close, ...this.step({ type: 'clock', now: this.now })];
    }
    trade(close: number, more: { high?: number; low?: number; total?: number; simulated?: boolean; at?: number; code?: string } = {}): CoreEffect[] {
        if (!more.simulated) { this.last = close; this.close = { date: taipeiDate(this.now), price: close }; }
        return this.step({
            type: 'market', now: this.now,
            event: {
                type: 'trade', code: more.code ?? '2330', at: more.at ?? this.now, close, volume: 1, totalVolume: more.total ?? 1000,
                high: more.high ?? Math.max(close, 100), low: more.low ?? Math.min(close, 100), avgPrice: 100, tickSide: 'outer', simulated: more.simulated ?? false,
            },
        });
    }
    book(bids: [number, number][], asks: [number, number][], simulated = false): CoreEffect[] {
        const levels = (x: [number, number][]): BookLevel[] => x.map(([price, volume]) => ({ price, volume }));
        return this.step({ type: 'market', now: this.now, event: { type: 'book', code: '2330', at: this.now, bids: levels(bids), asks: levels(asks), simulated } });
    }
    /** bookFresh：快照的最佳買賣與手上五檔一致；bookConfirmed：而且足以證明條件要看的價位 */
    verified(bookConfirmed = false, bookFresh = bookConfirmed): CoreEffect[] {
        return this.step({ type: 'feedVerified', now: this.now, contract: TSMC, bookFresh, bookConfirmed });
    }
    gapOpen(kind: FeedGap['kind'], from = this.now, contract: ContractRef | null = null): CoreEffect[] {
        return this.step({ type: 'gapOpened', now: this.now, contract, gap: { kind, from, to: null } });
    }
    gapClose(kind: FeedGap['kind'], from: number, contract: ContractRef | null = null): CoreEffect[] {
        return this.step({ type: 'gapClosed', now: this.now, contract, gap: { kind, from, to: this.now } });
    }
    result(intentKey: string, outcome: DispatchOutcome): CoreEffect[] { return this.step({ type: 'dispatchResult', now: this.now, intentKey, outcome }); }
    report(report: OrderReport): CoreEffect[] { return this.step({ type: 'orderReport', now: this.now, report }); }

    // ── 建立 ──
    facts(patch: Partial<ContractFacts> = {}, contract = TSMC): ContractFacts {
        return { contract, session: this.session, last: this.last, bid1: null, ask1: null, dayTrade: true, ...patch };
    }
    ctx(patch: Partial<DraftContext> = {}): DraftContext {
        return {
            now: this.now, gates: { ...this.gates, infoCheckedAt: this.now }, limits: DEFAULT_LIMITS, features: FIRST_BATCH_FEATURES,
            accounts: [{ account: ACCOUNT, env: 'simulation', usable: true }], contracts: [this.facts()],
            positions: this.snapshot(), orders: this.orders, ids: Array.from({ length: 5 }, (_, i) => `p${this.seq}-${i}`), ...patch,
        };
    }
    /** 經過 buildDraft 建立並啟用；回傳條件編號 */
    arm(all: Leaf[], action: Partial<Action> = {}, more: Partial<PlanInput> = {}, replaces: string | null = null): string {
        const d = core.buildDraft(this.state, { plans: [planInput(all, action, more)], group: 'none', replaces }, this.ctx());
        if (!d.ok) throw new Error(`建立失敗 ${JSON.stringify(d)}`);
        const plan = { ...d.plans[0]!, digest: 'd' };
        this.command({ op: 'arm', draftId: 'x', plans: [plan] });
        return plan.id;
    }
    armEntry(all: Leaf[], action: Partial<Action> = {}, more: Partial<PlanInput> = {}): string { return this.arm(all, { ...ENTRY, ...action }, more); }
    /** 略過檢查，直接放入一個條件 */
    armRaw(patch: Partial<Plan>, all: Leaf[] = [leaf('price', { mode: 'touchLte', price: 95 })]): string {
        const id = patch.id ?? `raw${this.seq}`;
        this.command({
            op: 'arm', draftId: 'x', plans: [{
                id, rev: 0, env: 'simulation', account: ACCOUNT, contract: TSMC, status: 'draft', reason: null, askUntil: null, result: null,
                validity: { kind: 'today', endAt: stockDayEnd(this.now), session: 'day' }, rule: { all }, onFire: 'send', action: EXIT, protect: null, group: null,
                replaces: null, note: '', digest: 'd', createdAt: this.now, updatedAt: this.now,
                inputGuard: { min: null, max: null }, alert: null, lastClose: null, ...patch,
            }],
        });
        return id;
    }

    // ── 送單 ──
    plan(id: string): Plan { return this.state.engine.plans[id]!; }
    intents(planId: string): SendIntent[] { return core.view(this.state, planId, this.now)!.intents; }
    prepareFacts(patch: Partial<PrepareFacts> = {}): PrepareFacts {
        return {
            now: this.now, gates: { ...this.gates, infoCheckedAt: this.now }, limits: DEFAULT_LIMITS, contract: this.facts(),
            orders: this.orders, positions: this.snapshot(), tags: [this.tag()], confirmed: null, ...patch,
        };
    }
    private tagSeq = 0;
    tag(): string { this.tagSeq += 1; return `c${this.tagSeq.toString(36).padStart(5, '0')}`; }
    prepare(planId: string, patch: Partial<PrepareFacts> = {}): string[] {
        return this.commit(core.prepare(this.state, planId, this.prepareFacts(patch))).intentKeys;
    }
    start(key: string, patch: Partial<PrepareFacts> = {}) {
        return this.commit(core.startDispatch(this.state, key, this.prepareFacts(patch)));
    }
    /** prepare → startDispatch，回傳已開始送出的 key */
    send(planId: string, patch: Partial<PrepareFacts> = {}): string {
        const [key] = this.prepare(planId, patch);
        if (!key) throw new Error(`沒有產生送單：${JSON.stringify(this.plan(planId))}`);
        const s = this.start(key);
        if (!s.ok) throw new Error(`送出前被擋下：${s.reason}`);
        return key;
    }
    accept(key: string, ordno = `o-${key}`): void {
        this.result(key, { status: 'accepted', ref: this.ref(ordno), reserved: false, instanceId: this.instanceId });
    }
    ref(ordno: string | null, tradeId: string | null = ordno && `t-${ordno}`) {
        return { broker: 'sinopac' as const, tradeId, instanceId: this.instanceId, seqno: null, ordno, orderDate: taipeiDate(this.now) };
    }
    deal(ordno: string, quantity: number, seq: string, tag: string | null = null): void {
        this.report({
            eventId: seq, instanceId: this.instanceId, accountKey: ACCOUNT.key, kind: 'deal', tag, ref: this.ref(ordno),
            fill: { exchangeSeq: seq, quantity, price: 95, at: this.now },
        });
    }
    row(patch: Partial<OrderRow> & { ordno?: string } = {}): OrderRow {
        const { ordno = 'x1', ...rest } = patch;
        return {
            ref: this.ref(ordno), accountKey: ACCOUNT.key, tag: null, code: '2330', side: 'Sell', lot: 'Common', price: 90, quantity: 1,
            filled: 0, cancelled: 0, terminal: false, placedAt: this.now, ...rest,
        };
    }
    offer(planId: string, patch: Partial<DraftContext> = {}): ConfirmOffer {
        const o = core.buildOffer(this.state, planId, this.ctx(patch));
        if (!o.ok) throw new Error(`沒有報價：${o.code}`);
        return { ...o.offer, confirmDigest: 'cd' };
    }
    /** 使用者確認並送出 */
    confirm(planId: string): string[] {
        const confirmed = this.offer(planId);
        this.command({ op: 'confirm', planId });
        return this.prepare(planId, { confirmed });
    }
}

export const prepares = (effects: CoreEffect[]): string[] => effects.flatMap(e => (e.type === 'prepare' ? [e.planId] : []));
