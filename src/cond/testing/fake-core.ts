// src/cond/testing/fake-core.ts — fork：伺服器測試用的假核心，不是正式規則。
//
// 只支援「到價」條件、整張現股與單一 leg，但完整走過 contract.ts 規定的順序，
// 讓伺服器的落盤、送單、對帳與 API 可以在真正的核心完成前測試。
// gateChecks: false 時不檢查任何閘門，用來證明伺服器自己的硬性保護單獨有效。

import type { Core, CoreResult, CoreState, Failure, PrepareFacts, StartResult } from '../core/contract';
import type {
    CoreCommand, CoreEffect, CoreInput, DispatchOutcome, EngineState, FeedGap, Gates, HistoryItem, JournalBody, JournalRecord, LeafResult,
    OrderPreview, OrderProgress, OrderRow, Plan, PlanInput, PlanStatus, PlanView, PositionKey, PositionSnapshot, ReasonCode, SendIntent, WarningCode,
} from '../core/model';
import { DISPATCH_TRANSITIONS, GAP_PRIORITY, INFO_FRESH_MS, LONG_GAP_MS, PLAN_TRANSITIONS, REASONS } from '../core/model';

interface Runtime {
    gates: Gates | null;
    last: Record<string, number>;
    positions: PositionSnapshot[];
    orders: OrderRow[];
    gaps: { code: string | null; gap: FeedGap }[];
    /** 缺口剛結束、還沒看到成交的商品 */
    afterGap: Record<string, FeedGap>;
    preparing: Record<string, true>;
}
type State = CoreState<Runtime>;

const emptyProgress = (): OrderProgress => ({ filled: 0, cancelled: 0, fills: {}, terminal: false, terminalKind: null, reserved: false });
const samePosition = (a: PositionKey, b: PositionKey) =>
    a.env === b.env && a.accountKey === b.accountKey && a.code === b.code && a.cond === b.cond && a.exitSide === b.exitSide;
const positionOf = (p: Plan): PositionKey => ({ env: p.env, accountKey: p.account.key, code: p.contract.code, cond: p.action.cond, exitSide: p.action.side });
const LIVE: PlanStatus[] = ['armed', 'paused', 'held', 'suspended', 'needsConfirm', 'firing'];

// ───────── 狀態更新：step 與重播共用 ─────────

function reduce(engine: EngineState, body: JournalBody, at: number): EngineState {
    const intent = (key: string, change: (i: SendIntent) => Partial<SendIntent>): EngineState => {
        const i = engine.intents[key];
        return i ? { ...engine, intents: { ...engine.intents, [key]: { ...i, ...change(i) } } } : engine;
    };
    switch (body.t) {
        case 'planArmed': return { ...engine, plans: { ...engine.plans, [body.plan.id]: body.plan } };
        case 'planStatus': {
            const p = engine.plans[body.planId];
            if (!p) return engine;
            return { ...engine, plans: { ...engine.plans, [p.id]: { ...p, status: body.to, reason: body.reason, result: body.result, rev: body.rev, updatedAt: at } } };
        }
        case 'intentsPrepared': return {
            ...engine,
            intents: { ...engine.intents, ...Object.fromEntries(body.intents.map(i => [i.key, i])) },
            reservations: { ...engine.reservations, ...Object.fromEntries(body.reservations.map(r => [r.intentKey, r])) },
        };
        case 'dispatchStarted': return intent(body.intentKey, () => ({ dispatch: 'dispatchStarted', dispatchedAt: body.at }));
        case 'dispatchResult': return intent(body.intentKey, i => {
            const o = body.outcome;
            if (i.dispatch !== o.status && !DISPATCH_TRANSITIONS[i.dispatch].includes(o.status)) throw new Error(`${i.dispatch} → ${o.status}`);
            return {
                dispatch: o.status,
                ref: 'ref' in o ? o.ref ?? i.ref : i.ref,
                error: 'code' in o ? { code: o.code, message: o.message } : null,
                progress: o.status === 'accepted' ? { ...i.progress, reserved: o.reserved } : i.progress,
            };
        });
        case 'orderMatched': return intent(body.intentKey, () => ({ dispatch: 'accepted', ref: body.ref }));
        case 'orderProgress': return intent(body.intentKey, () => ({ progress: body.progress }));
        case 'resolved': return body.decision.result === 'notSent' ? intent(body.intentKey, () => ({ dispatch: 'closedNotSent' })) : engine;
        case 'cancel': return { ...engine, cancels: { ...engine.cancels, [body.cancel.key]: body.cancel } };
        case 'pauseAll': return { ...engine, pausedAll: { on: body.on, reason: body.on ? body.reason : null, at } };
        case 'browser': return { ...engine, browsers: { ...engine.browsers, [body.digest.clientId]: body.digest } };
        case 'browserDismissed': {
            const { [body.clientId]: _gone, ...browsers } = engine.browsers;
            return { ...engine, browsers };
        }
        default: return engine;
    }
}

class Step {
    readonly events: JournalBody[] = [];
    readonly effects: CoreEffect[] = [];
    engine: EngineState;
    constructor(state: State, readonly runtime: Runtime, readonly now: number) { this.engine = state.engine; }

    emit(body: JournalBody): void {
        this.events.push(body);
        this.engine = reduce(this.engine, body, this.now);
    }
    status(planId: string, to: PlanStatus, reason: ReasonCode | null, result: Plan['result'] = null): void {
        const p = this.engine.plans[planId];
        if (!p || !PLAN_TRANSITIONS[p.status].includes(to)) return;
        this.emit({ t: 'planStatus', planId, rev: p.rev + 1, from: p.status, to, reason, result });
    }
    finish(): CoreResult<Runtime> {
        return {
            state: { engine: this.engine, runtime: this.runtime },
            effects: [...(this.events.length ? [{ type: 'journal' as const, events: this.events }] : []), ...this.effects],
        };
    }
}

function triggered(plan: Plan, runtime: Runtime): boolean {
    return plan.rule.all.every(leaf => {
        const last = runtime.last[leaf.contract.code];
        if (last === undefined || leaf.kind !== 'price') return false;
        return leaf.params.mode === 'touchLte' || leaf.params.mode === 'crossDown' ? last <= leaf.params.price : last >= leaf.params.price;
    });
}

/** 送出結果 → Plan 狀態 */
function afterResult(s: Step, intentKey: string, outcome: DispatchOutcome): void {
    const intent = s.engine.intents[intentKey];
    const plan = intent && s.engine.plans[intent.planId];
    if (!intent || !plan) return;
    if (outcome.status === 'shadow') s.status(plan.id, 'done', 'sendOff', 'shadow');
    else if (outcome.status === 'unknown') s.effects.push({ type: 'reconcile', intentKeys: [intentKey] });
    else if (outcome.status !== 'accepted') {
        if (intent.intent === 'exit') s.status(plan.id, 'needsConfirm', outcome.status === 'refused' ? 'exitRefused' : 'exitNotSent');
        else s.status(plan.id, 'done', null, outcome.status);
    }
}

function progress(s: Step, intent: SendIntent, change: Partial<OrderProgress>): void {
    const p = intent.progress;
    const next: OrderProgress = {
        ...p, ...change,
        filled: Math.max(p.filled, change.filled ?? 0), cancelled: Math.max(p.cancelled, change.cancelled ?? 0), terminal: p.terminal || !!change.terminal,
    };
    if (next.filled >= intent.order.quantity) next.terminal = true;
    if (JSON.stringify(next) === JSON.stringify(p)) return;
    s.emit({ t: 'orderProgress', intentKey: intent.key, progress: next });
    if (next.terminal) s.status(intent.planId, 'done', null, next.filled >= intent.order.quantity ? 'filled' : next.filled ? 'partial' : 'none');
}

function adopt(s: Step, intent: SendIntent, ref: OrderRow['ref']): SendIntent {
    if (intent.dispatch !== 'accepted' || intent.ref?.instanceId !== ref.instanceId) s.emit({ t: 'orderMatched', intentKey: intent.key, ref, by: 'tag' });
    return s.engine.intents[intent.key]!;
}

function command(s: Step, c: CoreCommand): void {
    switch (c.op) {
        case 'arm':
            for (const plan of c.plans) {
                s.emit({ t: 'planArmed', plan: { ...plan, status: 'armed', rev: plan.rev + 1 } });
                if (plan.replaces) s.status(plan.replaces, 'cancelled', 'planChanged');
            }
            s.effects.push({ type: 'watch', contracts: fakeCore.watched({ engine: s.engine, runtime: s.runtime }) });
            break;
        case 'pause': s.status(c.planId, 'paused', 'userPaused'); break;
        case 'resume': s.status(c.planId, 'armed', null); break;
        case 'cancel': s.status(c.planId, 'cancelled', null); break;
        case 'confirm': {
            const plan = s.engine.plans[c.planId];
            const attempt = Object.values(s.engine.intents).filter(i => i.planId === c.planId).reduce((n, i) => Math.max(n, i.attempt), 0) + 1;
            if (plan?.status === 'needsConfirm') s.effects.push({ type: 'prepare', planId: c.planId, attempt, priority: plan.action.intent });
            break;
        }
        case 'resolve': {
            const row = s.runtime.orders.find(r => c.decision.result === 'found' && r.ref.tradeId === c.decision.tradeId);
            const intent = s.engine.intents[c.intentKey]!;
            if (row) progress(s, adopt(s, intent, row.ref), { filled: row.filled, cancelled: row.cancelled, terminal: row.terminal });
            else { s.emit({ t: 'resolved', intentKey: c.intentKey, decision: c.decision }); s.status(intent.planId, 'done', null, 'closedUnknown'); }
            break;
        }
        case 'pauseAll':
            s.emit({ t: 'pauseAll', on: true, reason: c.reason });
            for (const p of Object.values(s.engine.plans)) if (p.status === 'armed' || p.status === 'held') s.status(p.id, 'paused', 'pausedAll');
            break;
        case 'resumeAll':
            s.emit({ t: 'pauseAll', on: false, reason: c.reason });
            for (const p of Object.values(s.engine.plans)) if (p.status === 'paused' && p.reason === 'pausedAll') s.status(p.id, 'armed', null);
            break;
        case 'browser': {
            s.emit({ t: 'browser', digest: c.digest });
            for (const p of Object.values(s.engine.plans)) {
                const hit = p.action.intent === 'exit' && c.digest.exits?.some(e => e.accountKey === p.account.key && (e.code === null || e.code === p.contract.code));
                if (hit) s.status(p.id, 'held', 'browserConflict');
            }
            break;
        }
        case 'dismissBrowser': s.emit({ t: 'browserDismissed', clientId: c.clientId }); break;
    }
}

function step(state: State, input: CoreInput): CoreResult<Runtime> {
    let runtime = state.runtime;
    const set = (change: Partial<Runtime>) => { runtime = { ...runtime, ...change }; };
    if (input.type === 'gates') set({ gates: input.gates });
    if (input.type === 'positions') set({ positions: input.snapshots });
    if (input.type === 'orderList') set({ orders: input.rows });
    if (input.type === 'market' && input.event.type !== 'book' && !('simulated' in input.event && input.event.simulated)) {
        set({ last: { ...runtime.last, [input.event.code]: input.event.close } });
    }
    if (input.type === 'gapOpened') set({ gaps: [...runtime.gaps, { code: input.contract?.code ?? null, gap: input.gap }] });
    if (input.type === 'gapClosed') {
        const code = input.contract?.code ?? null;
        set({ gaps: runtime.gaps.filter(g => g.code !== code || g.gap.kind !== input.gap.kind) });
        const codes = code ? [code] : fakeCore.watched({ ...state, runtime }).map(c => c.code);
        // 重疊時取聯集，規則取優先順序最高的
        const merge = (old: FeedGap | undefined): FeedGap => (old && GAP_PRIORITY[old.kind] < GAP_PRIORITY[input.gap.kind]
            ? { ...old, from: Math.min(old.from, input.gap.from), to: input.gap.to } : { ...input.gap, from: Math.min(old?.from ?? Infinity, input.gap.from) });
        set({ afterGap: { ...runtime.afterGap, ...Object.fromEntries(codes.map(c => [c, merge(runtime.afterGap[c])])) } });
    }
    const s = new Step(state, runtime, input.now);
    switch (input.type) {
        case 'market': {
            const { event } = input;
            if (event.type === 'book' || ('simulated' in event && event.simulated)) break;
            const gap = runtime.afterGap[event.code];
            if (gap) { const { [event.code]: _done, ...afterGap } = runtime.afterGap; Object.assign(runtime, { afterGap }); }
            if (runtime.gaps.some(g => g.code === null || g.code === event.code)) break;
            for (const p of Object.values(s.engine.plans)) {
                if (p.status !== 'armed' || p.contract.code !== event.code || runtime.preparing[p.id] || !triggered(p, runtime)) continue;
                const ask = gap && (p.action.intent === 'entry' || ['restart', 'instance', 'resume'].includes(gap.kind) || (gap.to ?? input.now) - gap.from > LONG_GAP_MS);
                if (ask) { s.status(p.id, 'needsConfirm', 'crossedInGap'); continue; }
                if (p.onFire === 'ask') { s.status(p.id, 'needsConfirm', 'askFirst'); continue; }
                Object.assign(runtime, { preparing: { ...runtime.preparing, [p.id]: true } });
                s.effects.push({ type: 'prepare', planId: p.id, attempt: 1, priority: p.action.intent });
            }
            break;
        }
        case 'clock':
            for (const p of Object.values(s.engine.plans)) if (input.now >= p.validity.endAt && p.status !== 'firing') s.status(p.id, 'expired', 'expired');
            break;
        case 'command': command(s, input.command); break;
        case 'dispatchResult': {
            const intent = s.engine.intents[input.intentKey];
            // 回報先到、已經接上：晚到的回應不可推翻
            if (!intent || intent.dispatch === 'accepted') break;
            s.emit({ t: 'dispatchResult', intentKey: input.intentKey, outcome: input.outcome });
            afterResult(s, input.intentKey, input.outcome);
            break;
        }
        case 'orderReport': {
            const { report } = input;
            const found = Object.values(s.engine.intents).find(i => i.dispatch !== 'prepared'
                && ((report.tag !== null && i.tag === report.tag) || (i.ref?.tradeId && i.ref.tradeId === report.ref.tradeId)));
            if (!found) break;
            if (report.kind === 'refused') {
                if (found.dispatch === 'accepted') { progress(s, found, { terminal: true, terminalKind: 'refusedLater' }); break; }
                if (found.dispatch === 'refused') break;
                s.emit({ t: 'dispatchResult', intentKey: found.key, outcome: { status: 'refused', code: 'REPORT', message: '', ref: report.ref } });
                afterResult(s, found.key, { status: 'refused', code: 'REPORT', message: '', ref: report.ref });
                break;
            }
            const intent = adopt(s, found, report.ref);
            if (!report.fill || intent.progress.fills[report.fill.exchangeSeq]) break;
            const fills = { ...intent.progress.fills, [report.fill.exchangeSeq]: report.fill };
            progress(s, intent, { fills, filled: Object.values(fills).reduce((n, f) => n + f.quantity, 0) });
            break;
        }
        case 'orderList':
            for (const row of input.rows) {
                const hits = input.rows.filter(r => r.tag !== null && r.tag === row.tag);
                const found = hits.length === 1 ? Object.values(s.engine.intents).find(i => i.tag === row.tag && i.dispatch !== 'prepared') : undefined;
                if (found && found.dispatch !== 'refused') progress(s, adopt(s, found, row.ref), { filled: row.filled, cancelled: row.cancelled, terminal: row.terminal });
            }
            break;
        default: break;
    }
    return s.finish();
}

function gateReason(gates: Gates, now: number, instanceId: string | null): ReasonCode | null {
    if (gates.safeMode) return 'safeMode';
    if (gates.pausedAll) return 'pausedAll';
    if (!gates.webReachable) return 'webUnreachable';
    if (gates.env !== 'simulation') return 'envMismatch';
    if (instanceId !== null && gates.instanceId !== instanceId) return 'instanceChanged';
    return gates.infoCheckedAt === null || now - gates.infoCheckedAt > INFO_FRESH_MS ? 'envMismatch' : null;
}

function available(state: State, position: PositionKey, positions: PositionSnapshot[]): number | null {
    const held = positions.find(p => samePosition(p.position, position));
    if (!held) return null;
    const reserved = Object.values(state.engine.intents)
        .filter(i => samePosition(i.position, position) && !['refused', 'notSent', 'closedNotSent', 'shadow'].includes(i.dispatch) && !i.progress.terminal)
        .reduce((n, i) => n + (i.order.quantity - i.progress.filled) * 1_000, 0);
    return Math.max(0, held.quantity - reserved);
}

export interface FakeCoreOptions { gateChecks?: boolean }

export function createFakeCore({ gateChecks = true }: FakeCoreOptions = {}): Core<Runtime> {
    const check = (gates: Gates, now: number, instanceId: string | null) => (gateChecks ? gateReason(gates, now, instanceId) : null);

    const stop = (state: State, intentKey: string, reason: ReasonCode, now: number): StartResult<Runtime> => {
        const s = new Step(state, state.runtime, now);
        const outcome: DispatchOutcome = { status: 'notSent', code: reason, message: REASONS[reason].text, ref: null };
        s.emit({ t: 'dispatchResult', intentKey, outcome });
        afterResult(s, intentKey, outcome);
        return { ok: false, reason, ...s.finish() };
    };

    return {
        initial: () => ({
            engine: {
                schema: 1, seq: 0, plans: {}, intents: {}, cancels: {}, groups: {}, reservations: {}, browsers: {},
                pausedAll: { on: false, reason: null, at: null }, entryStopped: { on: false, reason: null },
            },
            runtime: { gates: null, last: {}, positions: [], orders: [], gaps: [], afterGap: {}, preparing: {} },
        }),
        restore(engine) { return { engine, runtime: this.initial().runtime }; },
        applyJournal: (state, record: JournalRecord) => ({ ...state, engine: reduce(state.engine, record.body, record.at) }),
        recover(state, now) {
            const s = new Step(state, { ...state.runtime, gaps: [{ code: null, gap: { kind: 'restart', from: now, to: null } }] }, now);
            for (const i of Object.values(state.engine.intents)) {
                if (i.dispatch !== 'prepared' && i.dispatch !== 'dispatchStarted') continue;
                const outcome: DispatchOutcome = { status: i.dispatch === 'prepared' ? 'notSent' : 'unknown', code: 'RESTART', message: '', ref: null };
                s.emit({ t: 'dispatchResult', intentKey: i.key, outcome });
                afterResult(s, i.key, outcome);
            }
            return s.finish();
        },
        step,

        buildDraft(state, input, ctx): { ok: true; plans: Plan[]; previews: OrderPreview[] } | Failure {
            const plans: Plan[] = [];
            const previews: OrderPreview[] = [];
            if (input.group !== 'none') return { ok: false, code: 'FEATURE_NOT_ENABLED', field: 'group' };
            const active = Object.values(state.engine.plans).filter(p => LIVE.includes(p.status)).length;
            if (active + input.plans.length > ctx.limits.activePlans) return { ok: false, code: 'LIMIT_EXCEEDED', field: 'plans' };
            for (const [i, p] of input.plans.entries()) {
                const facts = ctx.contracts.find(c => c.contract.code === p.contract.code)!;
                const account = ctx.accounts.find(a => a.account.key === p.accountKey)!.account;
                if (p.rule.all.some(l => l.kind !== 'price')) return { ok: false, code: 'FEATURE_NOT_ENABLED', field: `plans.${i}.rule` };
                const quantity = p.action.quantity === 'allClosable' ? 1 : p.action.quantity;
                if (quantity > ctx.limits.lotsPerOrder) return { ok: false, code: 'LIMIT_EXCEEDED', field: `plans.${i}.action.quantity` };
                const id = ctx.ids.shift();
                if (!id) throw new Error('ids');
                const plan: Plan = {
                    id, rev: 1, env: ctx.gates.env!, account, contract: p.contract, status: 'draft', reason: null, askUntil: null, result: null,
                    validity: { kind: p.validity.kind, endAt: ctx.now + 8 * 3600_000, session: 'day' }, rule: p.rule, onFire: p.onFire, action: p.action,
                    protect: p.protect, group: null, replaces: input.replaces, note: p.note, digest: '', createdAt: ctx.now, updatedAt: ctx.now, lastClose: null,
                };
                const warnings: WarningCode[] = [];
                if (ctx.gates.send === 'off') warnings.push('shadowMode');
                if (triggered(plan, { ...state.runtime, last: { [p.contract.code]: facts.last ?? NaN } })) warnings.push('alreadyTrue');
                plans.push(plan);
                previews.push({ plan, sentence: '測試', orders: [], worstAmount: null, leaves: [], closable: null, warnings });
            }
            return { ok: true, plans, previews };
        },
        canonicalPlan: ({ digest: _digest, ...plan }) => JSON.stringify(plan),
        buildOffer(state, planId, ctx) {
            const plan = state.engine.plans[planId]!;
            const last = ctx.contracts[0]?.last ?? null;
            if (last === null) return { ok: false, code: 'FEED_UNAVAILABLE' };
            return { ok: true, offer: {
                planId, rev: plan.rev, env: plan.env, instanceId: ctx.gates.instanceId!, orders: [], lastPrice: last,
                priceRange: { min: last * 0.98, max: last * 1.02 }, expiresAt: ctx.now + 30_000,
            } };
        },

        prepare(state, planId, facts: PrepareFacts) {
            const s = new Step(state, { ...state.runtime, preparing: { ...state.runtime.preparing } }, facts.now);
            delete s.runtime.preparing[planId];
            const plan = state.engine.plans[planId];
            const nothing = () => ({ ...s.finish(), intentKeys: [] });
            if (!plan || (plan.status !== 'armed' && !(plan.status === 'needsConfirm' && facts.confirmed))) return nothing();
            if (check(facts.gates, facts.now, null)) return nothing();
            const position = positionOf(plan);
            const exit = plan.action.intent === 'exit';
            let lots = plan.action.quantity === 'allClosable' ? Infinity : plan.action.quantity;
            if (exit) {
                const free = available(state, position, facts.positions ?? state.runtime.positions);
                if (free === null) { s.status(planId, 'needsConfirm', 'positionUnknown'); return nothing(); }
                lots = Math.min(lots, Math.floor(free / 1_000));
                if (lots === 0) { s.status(planId, 'firing', null); s.status(planId, 'done', 'noPosition', 'none'); return nothing(); }
            } else if (!facts.orders) { s.status(planId, 'needsConfirm', 'positionUnknown'); return nothing(); }
            const attempt = Object.values(state.engine.intents).filter(i => i.planId === planId).reduce((n, i) => Math.max(n, i.attempt), 0) + 1;
            const intent: SendIntent = {
                key: `${planId}#${attempt}#1`, planId, attempt, legNo: 1, intent: plan.action.intent, position,
                order: {
                    contract: plan.contract, side: plan.action.side, lot: 'Common', quantity: lots, cond: 'Cash', daytradeShort: false,
                    priceType: 'LMT', price: facts.contract.last ?? 0, tif: 'ROD', ocType: null,
                },
                tag: facts.tags[0]!, epoch: facts.gates.epoch, instanceId: facts.gates.instanceId ?? '', knownOrders: [], dispatch: 'prepared',
                ref: null, progress: emptyProgress(), error: null, preparedAt: facts.now, dispatchedAt: null, watchTagUntil: null,
            };
            s.emit({
                t: 'intentsPrepared', intents: [intent], suspend: [],
                reservations: [{ intentKey: intent.key, position, requested: lots * 1_000, matched: false, listRemaining: null, fills: [], released: false }],
            });
            s.status(planId, 'firing', null);
            s.effects.push({ type: 'dispatch', intentKeys: [intent.key], priority: plan.action.intent });
            return { ...s.finish(), intentKeys: [intent.key] };
        },
        startDispatch(state, intentKey, facts) {
            const intent = state.engine.intents[intentKey]!;
            const reason = check(facts.gates, facts.now, intent.instanceId) ?? (state.engine.plans[intent.planId]?.status !== 'firing' ? 'planChanged' : null);
            if (reason) return stop(state, intentKey, reason, facts.now);
            const s = new Step(state, state.runtime, facts.now);
            s.emit({ t: 'dispatchStarted', intentKey, at: facts.now });
            return { ok: true, ...s.finish() };
        },
        finalCheck(state, intentKey, gates) {
            if (!gateChecks) return null;
            const intent = state.engine.intents[intentKey]!;
            if (gates.pausedAll) return 'pausedAll';
            if (gates.epoch !== intent.epoch) return 'safeMode';
            return gates.env !== 'simulation' || gates.instanceId !== intent.instanceId ? 'envMismatch' : null;
        },

        leaves: (state, planId): LeafResult[] => (state.engine.plans[planId]?.rule.all ?? []).map(l => ({
            leafId: l.id, value: 'unknown', askFirst: null, observed: state.runtime.last[l.contract.code] ?? null, reason: null, asOf: null,
        })),
        view(state, planId, now): PlanView | null {
            const plan = state.engine.plans[planId];
            return plan ? { plan, leaves: this.leaves(state, planId, now), intents: Object.values(state.engine.intents).filter(i => i.planId === planId) } : null;
        },
        closable(state, position) {
            const held = state.runtime.positions.find(p => samePosition(p.position, position))?.quantity ?? null;
            const free = available(state, position, state.runtime.positions);
            return { position, held, otherWorking: 0, engineReserved: held !== null && free !== null ? held - free : 0, available: free, oddShares: (held ?? 0) % 1_000 };
        },
        candidates(state, planId) {
            const intents = Object.values(state.engine.intents).filter(i => i.planId === planId && i.dispatch === 'unknown');
            return state.runtime.orders.filter(r => intents.some(i => r.code === i.order.contract.code && r.side === i.order.side && r.tag === null && r.quantity === i.order.quantity));
        },
        watched(state) {
            const out = new Map(Object.values(state.engine.plans).filter(p => LIVE.includes(p.status))
                .flatMap(p => [p.contract, ...p.rule.all.map(l => l.contract)]).map(c => [c.code, c]));
            return [...out.values()];
        },
        unprotected: state => Object.values(state.engine.plans).filter(p => p.action.intent === 'exit' && LIVE.includes(p.status)).map(positionOf),
        history(record): HistoryItem | null {
            const { body } = record;
            if (body.t === 'planStatus') return { seq: record.seq, at: record.at, planId: body.planId, text: body.to, reason: body.reason };
            return body.t === 'pauseAll' ? { seq: record.seq, at: record.at, planId: null, text: 'pauseAll', reason: body.reason } : null;
        },
    };
}

export const fakeCore: Core<Runtime> = createFakeCore();

/** 測試用的最小條件：到價送出一張 */
export function priceInput(over: { accountKey: string; code?: string; mode?: 'touchLte' | 'touchGte'; price?: number; intent?: 'entry' | 'exit'; quantity?: number; onFire?: 'send' | 'ask' }): PlanInput {
    const contract = { securityType: 'STK' as const, exchange: 'TSE', code: over.code ?? '2330', targetCode: null, name: '' };
    const intent = over.intent ?? 'exit';
    return {
        accountKey: over.accountKey, contract,
        rule: { all: [{ id: 'a', kind: 'price', contract, params: { mode: over.mode ?? 'touchLte', price: over.price ?? 900 }, latchSec: 0 }] },
        onFire: over.onFire ?? 'send',
        action: {
            side: intent === 'exit' ? 'Sell' : 'Buy', intent, lot: 'Common', quantity: over.quantity ?? 1, cond: 'Cash', daytradeShort: false,
            price: { kind: 'limitOffset', base: 'last', ticks: 0 }, tif: 'ROD', guard: { min: null, max: null },
        },
        validity: { kind: 'today' }, protect: null, note: '',
    };
}
