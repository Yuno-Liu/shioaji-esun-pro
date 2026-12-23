// src/cond/core/reducer.ts — fork：journal 事件 → 引擎狀態。
//
// 引擎狀態只能由這裡改變：step()／prepare() 每產生一個事件就立刻套用，重播時套用同一份事件，
// 所以兩邊必然相同。事件與目前狀態不符（非法轉移、版本跳號）代表 journal 損毀，丟出 JournalError，
// 由伺服器進入安全模式。

import {
    DISPATCH_TRANSITIONS, PLAN_TRANSITIONS, SCHEMA_VERSION,
    type DispatchStatus, type EngineState, type JournalBody, type Plan, type PlanStatus, type ReasonCode, type SendIntent,
} from './model';
import { nextStockClose, stockDayEnd } from './time';

export class JournalError extends Error {}

const bad = (message: string): never => { throw new JournalError(message); };

/** 只讀自有屬性；鍵可能來自外部輸入 */
export const own = <T>(rec: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(rec, key) ? rec[key] : undefined);

export const emptyEngine = (): EngineState => ({
    schema: SCHEMA_VERSION,
    seq: 0,
    plans: {},
    intents: {},
    cancels: {},
    groups: {},
    reservations: {},
    browsers: {},
    pausedAll: { on: false, reason: null, at: null },
    entryStopped: { on: false, reason: null },
});

export const canPlanMove = (from: PlanStatus, to: PlanStatus): boolean => PLAN_TRANSITIONS[from].includes(to);
export const canDispatchMove = (from: DispatchStatus, to: DispatchStatus): boolean => DISPATCH_TRANSITIONS[from].includes(to);

/** 今天已送不出去或出場單沒有送出：至少留到下一個交易日收盤，不讓它當天就無聲到期 */
const KEEP_ASKING: readonly ReasonCode[] = ['closingTrade', 'exitNotSent', 'exitRefused'];

function askUntilOf(plan: Plan, reason: ReasonCode | null, at: number): number {
    const extend = at >= plan.validity.endAt || (reason !== null && KEEP_ASKING.includes(reason));
    return extend ? Math.max(plan.validity.endAt, nextStockClose(at)) : plan.validity.endAt;
}

const planOf = (e: EngineState, id: string): Plan => own(e.plans, id) ?? bad(`找不到條件 ${id}`);
const intentOf = (e: EngineState, key: string): SendIntent => own(e.intents, key) ?? bad(`找不到送單 ${key}`);
const withPlan = (e: EngineState, plan: Plan): EngineState => ({ ...e, plans: { ...e.plans, [plan.id]: plan } });
const withIntent = (e: EngineState, intent: SendIntent): EngineState => ({ ...e, intents: { ...e.intents, [intent.key]: intent } });

function moveDispatch(intent: SendIntent, to: DispatchStatus): SendIntent {
    if (!canDispatchMove(intent.dispatch, to)) bad(`送單 ${intent.key} 不可由 ${intent.dispatch} 變成 ${to}`);
    return { ...intent, dispatch: to };
}

function apply(e: EngineState, body: JournalBody, at: number): EngineState {
    switch (body.t) {
        case 'planArmed':
            if (own(e.plans, body.plan.id)) bad(`條件 ${body.plan.id} 重複啟用`);
            return withPlan(e, body.plan);
        case 'planStatus': {
            const plan = planOf(e, body.planId);
            if (plan.status !== body.from || body.rev !== plan.rev + 1 || !canPlanMove(body.from, body.to)) {
                bad(`條件 ${plan.id} 不可由 ${plan.status} 變成 ${body.to}`);
            }
            return withPlan(e, {
                ...plan,
                rev: body.rev,
                status: body.to,
                reason: body.reason,
                result: body.result,
                askUntil: body.to === 'needsConfirm' ? askUntilOf(plan, body.reason, at) : null,
                updatedAt: at,
            });
        }
        case 'intentsPrepared': {
            const intents = { ...e.intents };
            for (const i of body.intents) {
                if (Object.hasOwn(intents, i.key)) bad(`送單 ${i.key} 重複`);
                intents[i.key] = i;
            }
            const reservations = { ...e.reservations };
            for (const r of body.reservations) reservations[r.intentKey] = r;
            return { ...e, intents, reservations };
        }
        case 'dispatchStarted':
            return withIntent(e, { ...moveDispatch(intentOf(e, body.intentKey), 'dispatchStarted'), dispatchedAt: body.at });
        case 'dispatchResult': {
            const o = body.outcome;
            const next = moveDispatch(intentOf(e, body.intentKey), o.status);
            if (o.status === 'accepted') {
                return withIntent(e, { ...next, ref: o.ref, error: null, progress: { ...next.progress, reserved: next.progress.reserved || o.reserved } });
            }
            if (o.status === 'shadow') return withIntent(e, next);
            return withIntent(e, { ...next, ref: o.ref ?? next.ref, error: { code: o.code, message: o.message } });
        }
        case 'orderMatched': {
            const intent = intentOf(e, body.intentKey);
            const next = intent.dispatch === 'accepted' ? intent : moveDispatch(intent, 'accepted');
            return withIntent(e, { ...next, ref: body.ref, error: null });
        }
        case 'orderProgress':
            return withIntent(e, { ...intentOf(e, body.intentKey), progress: body.progress });
        case 'resolved': {
            const intent = intentOf(e, body.intentKey);
            if (body.decision.result === 'found') return e;
            return withIntent(e, { ...moveDispatch(intent, 'closedNotSent'), watchTagUntil: stockDayEnd(at) });
        }
        case 'cancel':
            return { ...e, cancels: { ...e.cancels, [body.cancel.key]: body.cancel } };
        case 'group':
            return { ...e, groups: { ...e.groups, [body.group.id]: body.group } };
        case 'reservation':
            return { ...e, reservations: { ...e.reservations, [body.entry.intentKey]: body.entry } };
        case 'lastClose':
            return withPlan(e, { ...planOf(e, body.planId), lastClose: { date: body.date, price: body.price } });
        case 'pauseAll':
            return { ...e, pausedAll: { on: body.on, reason: body.on ? body.reason : null, at: body.on ? at : null } };
        case 'entryStopped':
            return { ...e, entryStopped: { on: body.on, reason: body.on ? body.reason : null } };
        case 'browser':
            return { ...e, browsers: { ...e.browsers, [body.digest.clientId]: body.digest } };
        case 'browserDismissed': {
            const browsers = { ...e.browsers };
            delete browsers[body.clientId];
            return { ...e, browsers };
        }
        // 只供歷程或行情記憶使用，不改變引擎狀態
        case 'epoch':
        case 'planFired':
        case 'extreme':
        case 'note':
            return e;
        default:
            return bad(`不認得的事件 ${(body as { t: string }).t}`);
    }
}

export function reduce(engine: EngineState, body: JournalBody, at: number): EngineState {
    return { ...apply(engine, body, at), seq: engine.seq + 1 };
}
