// src/cond/core/dispatch.ts — fork：送出前的閘門、數量與出價（純函式）。規則見 docs/fork/conditional-orders.md §7、§8.2、§8.3。

import type { ContractFacts, CoreResult, DraftContext, Failure, PrepareFacts, StartResult } from './contract';
import type { ConfirmOffer, Gates, IntentKey, Limits, Plan, ReasonCode, ResolvedOrder, SendIntent } from './model';
import { CONFIRM_TTL_MS, FIRST_BATCH_SCOPE, INFO_FRESH_MS, REASONS } from './model';
import { browserConflicts, entryBlocked, onGates, onSession, refreshWatch } from './engine';
import { accounted, applyOrderList, applyPositions, markNotSent } from './orders';
import { amountOf, guardRange, resolveOrder, withinGuard } from './pricing';
import { emptyProgress } from './progress';
import { closableOf, LOT_SHARES, reservationOf, rowIds, snapshotUnsure } from './quantity';
import { own } from './reducer';
import { intentsOf, planPosition, positionId, Tx, type Pending, type Runtime, type State } from './runtime';
import { ceilTick, floorTick, gte, lte } from './ticks';
import { inStockSession, minuteOfDay, STOCK_AUCTION, STOCK_CLOSE, taipeiDate } from './time';

/** 確認報價的有效價格範圍：現價上下各 1% */
const OFFER_RANGE_PCT = 1;

const infoStale = (g: Gates, now: number): boolean => g.infoCheckedAt === null || Math.abs(now - g.infoCheckedAt) > INFO_FRESH_MS;

/** 環境與帳戶的三道保護：任一不符或未知都不送 */
function envBlock(plan: Plan, g: Gates, now: number): ReasonCode | null {
    if (g.safeMode) return 'safeMode';
    if (plan.env !== FIRST_BATCH_SCOPE.env || plan.account.broker !== FIRST_BATCH_SCOPE.broker) return 'productionBlocked';
    if (g.env !== plan.env || g.instanceId === null) return 'envMismatch';
    if (infoStale(g, now)) return 'envMismatch';
    if (!g.webReachable) return 'webUnreachable';
    return null;
}

const isAuction = (now: number, facts: ContractFacts): boolean => minuteOfDay(now) >= STOCK_AUCTION || facts.session.phase === 'closingAuction';

function sessionBlock(tx: Tx, now: number, facts: ContractFacts): ReasonCode | null {
    if (minuteOfDay(now) >= STOCK_CLOSE) return 'closingTrade';
    const today = taipeiDate(now);
    if (!inStockSession(now) || facts.session.phase === 'closed' || facts.session.tradingDay !== today) return 'marketClosed';
    if (facts.session.suspended) return 'suspended';
    if (!facts.session.tradedToday && tx.quote(facts.contract.code).trade?.day !== today) return 'noTradeToday';
    return null;
}

/** 頻率與單日上限；零送出的不計 */
function limitBlock(tx: Tx, plan: Plan, order: ResolvedOrder, last: number | null, limitUp: number | null, limits: Limits): boolean {
    const today = taipeiDate(tx.now);
    const sent = Object.values(tx.engine.intents).filter(i => i.dispatch !== 'notSent' && i.dispatch !== 'shadow' && taipeiDate(i.preparedAt) === today);
    if (sent.filter(i => i.order.contract.code === order.contract.code && tx.now - i.preparedAt < 60_000).length >= limits.sendsPerSymbolPerMinute) return true;
    const same = sent.filter(i => i.intent === plan.action.intent);
    // 出場已受庫存與張數限制，不看金額：高價股 1 張就可能超過，不可因此擋下停損
    if (plan.action.intent === 'exit') return same.length >= limits.exitsPerDay;
    const amount = amountOf(order, last, limitUp);
    if (amount === null || amount > limits.amountPerOrder) return true;
    const used = same.reduce((s, i) => s + (amountOf(i.order, last, limitUp) ?? 0), 0);
    return same.length >= limits.entriesPerDay || used + amount > limits.entryAmountPerDay;
}

type Sized = { kind: 'ok'; lots: number; reduced: boolean } | { kind: 'none' } | { kind: 'ask'; reason: ReasonCode };

/** 出場讀不到可用的庫存時，觸發後最多再試這麼久才先問 */
export const POSITION_WAIT_MS = 15_000;

const UNACCOUNTED_TEXT = '還不知道先前的委託成交多少，不能再送一次。請到委託頁核對：已全部成交就取消這個條件；沒有的話，取消後重新建立';

/** 出場數量：扣除先前已成交的部分，不超過可送量 */
function sizeOf(tx: Tx, plan: Plan, freshAfter: number | null, triggeredAt: number | null = null): Sized {
    const { quantity, intent } = plan.action;
    const prior = intentsOf(tx.engine, plan.id);
    const filled = prior.reduce((s, i) => s + i.progress.filled, 0);
    if (intent === 'entry') {
        if (typeof quantity !== 'number') return { kind: 'ask', reason: 'positionUnknown' };
        return quantity - filled > 0 ? { kind: 'ok', lots: quantity - filled, reduced: false } : { kind: 'none' };
    }
    const position = planPosition(plan);
    const snap = own(tx.rt.positions, positionId(position));
    // 「全部可賣」曾經送達券商的，再送一次時只補那一次沒賣掉的，不含之後買進的
    const target = quantity !== 'allClosable' ? quantity : prior.find(i => i.dispatch === 'accepted')?.order.quantity ?? null;
    // 刪單回報不含數量，推定失效也不知道成交多少：委託清單說明之前，再送一次可能多賣
    const unsettled = plan.reason === 'unknownOutcome' || prior.some(i => i.dispatch === 'accepted' && i.progress.terminalKind === 'cancelled' && !accounted(i));
    if (unsettled) return { kind: 'ask', reason: 'unknownOutcome' };
    // 前一天的清單與庫存可能漏掉之後的成交與委託，不拿來決定賣出數量
    const today = taipeiDate(tx.now);
    if (!tx.rt.orders || taipeiDate(tx.rt.orders.at) !== today) return { kind: 'ask', reason: 'ordersUnreadable' };
    if (!snap || taipeiDate(snap.queryStartedAt) !== today || snapshotUnsure(tx.rt, position) || (freshAfter !== null && snap.queryStartedAt <= freshAfter)) return { kind: 'ask', reason: 'positionUnknown' };
    // 觸發前讀到的 0 可能早於之後的買進：不可因此當成沒有庫存而結束停損
    if (snap.quantity <= 0 && triggeredAt !== null && snap.queryStartedAt < triggeredAt) return { kind: 'ask', reason: 'positionUnknown' };
    if (snap.quantity <= 0 || (target !== null && target <= filled)) return { kind: 'none' };
    const available = closableOf(tx.engine, tx.rt, position).available ?? 0;
    const max = Math.floor(available / LOT_SHARES);
    // 部位還在卻一張都不能賣（被其他賣單占用，或只剩零股）：不可當成沒有庫存而結束
    if (max <= 0) return { kind: 'ask', reason: available < snap.quantity ? 'positionOccupied' : 'exitNotSent' };
    const want = target === null ? max : Math.min(max, target - filled);
    return { kind: 'ok', lots: want, reduced: target !== null && want < target - filled };
}

/** 讀到的資料併入狀態；可能使條件暫停或改為暫時無法監看 */
function ingest(tx: Tx, f: Pick<PrepareFacts, 'gates' | 'contract' | 'orders' | 'positions'>): void {
    onGates(tx, f.gates);
    onSession(tx, f.contract.contract.code, f.contract.session);
    if (f.orders && f.gates.instanceId) applyOrderList(tx, f.gates.instanceId, f.orders);
    if (f.positions) applyPositions(tx, f.positions);
}

const lastOf = (tx: Tx, f: ContractFacts): number | null => f.last ?? tx.quote(f.contract.code).trade?.close ?? null;
const priceFacts = (tx: Tx, f: ContractFacts, trigger: number | null, now: number) => {
    const book = tx.quote(f.contract.code).book;
    return {
        last: lastOf(tx, f), bid1: f.bid1 ?? book?.bids[0]?.price ?? null, ask1: f.ask1 ?? book?.asks[0]?.price ?? null,
        trigger, session: f.session, auction: isAuction(now, f),
    };
};

export function prepare(state: State, planId: string, facts: PrepareFacts): CoreResult<Runtime> & { intentKeys: IntentKey[] } {
    const tx = new Tx(state, facts.now);
    const { pending } = tx.mem(planId);
    // 先取走：同一次觸發只能用一次，重複呼叫不會再送
    if (pending) tx.setMem(planId, { pending: null });
    ingest(tx, facts);
    const intentKeys = pending ? prepareOne(tx, planId, facts, pending) : [];
    refreshWatch(tx);
    return { ...tx.finish(), intentKeys };
}

function prepareOne(tx: Tx, planId: string, facts: PrepareFacts, pending: Pending): IntentKey[] {
    const { now, gates, limits, contract } = facts;
    const plan = tx.plan(planId);
    // 讀取期間被暫停、取消、到期，或找到先前的委託
    if (!plan || plan.status !== (pending.confirmed ? 'needsConfirm' : 'armed')) return [];
    const { action } = plan;
    const exit = action.intent === 'exit';
    const prior = intentsOf(tx.engine, planId);
    if (!pending.confirmed && prior.length > 0) return [];

    /** 自動：轉成需要確認；使用者已確認：維持需要確認並留下原因 */
    const ask = (reason: ReasonCode): IntentKey[] => {
        if (pending.confirmed) tx.note(planId, reason);
        else tx.move(planId, 'needsConfirm', reason);
        return [];
    };
    const hold = (reason: ReasonCode): IntentKey[] => {
        if (pending.confirmed) tx.note(planId, reason);
        else tx.move(planId, 'held', reason);
        return [];
    };

    if (tx.engine.pausedAll.on || gates.pausedAll) {
        if (pending.confirmed) tx.note(planId, 'pausedAll');
        else tx.move(planId, 'paused', 'pausedAll');
        return [];
    }
    const env = envBlock(plan, gates, now);
    if (env === 'safeMode') return [];
    // 只是 /info 讀得太久以前：留在觸發流程，請伺服器重讀；一直讀不到時由 PREPARE_TIMEOUT_MS 轉成先問
    if (env && !pending.confirmed && infoStale(gates, now) && !envBlock(plan, { ...gates, infoCheckedAt: now }, now)) {
        tx.setMem(planId, { pending });
        tx.effect({ type: 'prepare', planId, attempt: pending.attempt, priority: action.intent });
        return [];
    }
    if (env) return hold(env);
    if (exit && browserConflicts(tx.engine, planPosition(plan), gates)) return hold('browserConflict');
    if (!exit && entryBlocked(tx.engine, now)) return hold('entryBlocked');
    if (contract.contract.code !== plan.contract.code) return ask('planChanged');

    const closed = sessionBlock(tx, now, contract);
    if (closed) return ask(closed);
    if (now >= (pending.confirmed ? plan.askUntil ?? plan.validity.endAt : plan.validity.endAt)) return ask('expired');
    if (!exit && tx.engine.entryStopped.on) return ask('entryStopped');
    if (!exit && !facts.orders) return ask('ordersUnreadable');

    const size: Sized = exit && facts.positionDoubtful ? { kind: 'ask', reason: 'positionUnknown' } : sizeOf(tx, plan, pending.freshAfter, pending.at);
    if (size.kind === 'ask') {
        // 當天還沒讀到過，或行情中斷後還沒重讀到：券商回得慢，再等一下，不要馬上丟給使用者
        if (exit && !pending.confirmed && size.reason === 'positionUnknown' && now - pending.at < POSITION_WAIT_MS) {
            tx.setMem(planId, { pending });
            tx.effect({ type: 'prepare', planId, attempt: pending.attempt, priority: action.intent });
            return [];
        }
        return ask(size.reason);
    }
    if (size.kind === 'none') {
        tx.move(planId, 'firing', 'noPosition');
        tx.move(planId, 'done', 'noPosition', prior.some(i => i.progress.filled > 0) ? 'partial' : 'none');
        return [];
    }

    const pf = priceFacts(tx, contract, pending.triggerPrice, now);
    const resolved = resolveOrder(plan.contract, action, size.lots, pf);
    if (!resolved.ok) return ask(resolved.reason);
    let { order } = resolved;
    if (pending.confirmed) {
        const problem = offerProblem(plan, facts.confirmed, gates, now, pf.last, size.lots);
        if (problem) return ask(problem);
        // 使用者看到什麼就送什麼；只有收盤集合競價不收的價別與期別改用目前算出的
        const shown = facts.confirmed!.orders[0]!;
        order = pf.auction && (shown.priceType === 'MKT' || shown.tif !== 'ROD') ? { ...order, quantity: shown.quantity } : { ...shown, contract: plan.contract };
    } else {
        const guard = guardRange(action, pending.triggerPrice ?? pf.last, limits.entryGuardPct);
        if (!withinGuard(action, order, pf.last, guard)) return ask('guardExceeded');
        if (limitBlock(tx, plan, order, pf.last, contract.session.limitUp, limits)) return ask('limitReached');
    }
    // 每筆張數是硬上限，確認也不能超過
    if (order.quantity > limits.lotsPerOrder) return ask('limitReached');

    const tag = facts.tags[0];
    if (!tag || Object.values(tx.engine.intents).some(i => i.tag === tag)) throw new Error('prepare() 需要一個沒有用過的標記');
    const legNo = 0;
    const position = planPosition(plan);
    const intent: SendIntent = {
        key: `${planId}#${pending.attempt}#${legNo}`,
        planId, attempt: pending.attempt, legNo, intent: action.intent, position, order, tag,
        epoch: gates.epoch, instanceId: gates.instanceId!,
        knownOrders: (tx.rt.orders?.rows ?? [])
            .filter(r => r.accountKey === position.accountKey && r.code === position.code && r.side === order.side).flatMap(rowIds),
        dispatch: 'prepared', ref: null, progress: emptyProgress(), error: null, preparedAt: now, dispatchedAt: null, watchTagUntil: null,
    };
    const reservation = reservationOf(intent, undefined, now);
    // firing 寫在前面：寫到一半中斷時，recover() 看到 firing 但沒有 intent，可確定沒有送出
    tx.move(planId, 'firing', size.reduced ? 'reducedQuantity' : null);
    tx.emit({ t: 'intentsPrepared', intents: [intent], reservations: reservation ? [reservation] : [], suspend: [] });
    tx.setMem(planId, { userSent: pending.confirmed });
    if (gates.send !== 'simulation') {
        tx.emit({ t: 'dispatchResult', intentKey: intent.key, outcome: { status: 'shadow' } });
        if (reservation) tx.emit({ t: 'reservation', entry: { ...reservation, released: true } });
        tx.move(planId, 'done', 'sendOff', 'shadow');
        return [];
    }
    tx.effect({ type: 'dispatch', intentKeys: [intent.key], priority: action.intent });
    return [intent.key];
}

function offerProblem(plan: Plan, offer: ConfirmOffer | null, g: Gates, now: number, last: number | null, lots: number): ReasonCode | null {
    const shown = offer?.orders[0];
    if (!offer || !shown || offer.orders.length !== 1 || offer.planId !== plan.id || offer.rev !== plan.rev) return 'planChanged';
    if (shown.side !== plan.action.side || shown.lot !== plan.action.lot || shown.cond !== plan.action.cond
        || shown.contract.code !== plan.contract.code || !(shown.quantity > 0)) return 'planChanged';
    if (offer.env !== g.env || offer.instanceId !== g.instanceId) return 'envMismatch';
    if (now > offer.expiresAt) return 'expired';
    if (last === null || !gte(last, offer.priceRange.min) || !lte(last, offer.priceRange.max)) return 'guardExceeded';
    return shown.quantity > lots ? 'reducedQuantity' : null;
}

/** 送出前最後一次可中止的檢查 */
function startBlock(tx: Tx, intent: SendIntent, plan: Plan, f: Pick<PrepareFacts, 'gates' | 'contract' | 'limits'>): ReasonCode | null {
    const { gates: g, contract } = f;
    if (tx.engine.pausedAll.on || g.pausedAll) return 'pausedAll';
    const env = envBlock(plan, g, tx.now);
    if (env) return env;
    if (g.epoch !== intent.epoch) return 'safeMode';
    if (g.instanceId !== intent.instanceId) return 'instanceChanged';
    if (g.send !== 'simulation') return 'sendOff';
    if (intent.intent === 'exit' && browserConflicts(tx.engine, intent.position, g)) return 'browserConflict';
    if (intent.intent === 'entry' && tx.engine.entryStopped.on) return 'entryStopped';
    if (intent.intent === 'entry' && entryBlocked(tx.engine, tx.now)) return 'entryBlocked';
    const closed = sessionBlock(tx, tx.now, contract);
    if (closed) return closed;
    if (isAuction(tx.now, contract) && (intent.order.priceType === 'MKT' || intent.order.tif !== 'ROD')) return 'marketClosed';
    if (!tx.mem(plan.id).userSent && !withinGuard(plan.action, intent.order, lastOf(tx, contract), plan.action.guard)) return 'guardExceeded';
    return null;
}

export function startDispatch(
    state: State, intentKey: IntentKey, facts: Pick<PrepareFacts, 'now' | 'gates' | 'limits' | 'contract'>,
): StartResult<Runtime> {
    const tx = new Tx(state, facts.now);
    onGates(tx, facts.gates);
    const intent = own(tx.engine.intents, intentKey);
    const plan = intent && tx.plan(intent.planId);
    // 已停下、已送出或不存在：不再產生任何事件
    if (!intent || !plan || intent.dispatch !== 'prepared' || plan.status !== 'firing') {
        const reason = tx.engine.pausedAll.on ? tx.engine.pausedAll.reason ?? 'pausedAll' : 'planChanged';
        return { ok: false, reason, ...tx.finish() };
    }
    const reason = startBlock(tx, intent, plan, facts);
    if (reason === 'sendOff') {
        tx.emit({ t: 'dispatchResult', intentKey, outcome: { status: 'shadow' } });
        const r = own(tx.engine.reservations, intentKey);
        if (r) tx.emit({ t: 'reservation', entry: { ...r, released: true } });
        tx.move(plan.id, 'done', 'sendOff', 'shadow');
        return { ok: false, reason, ...tx.finish() };
    }
    if (reason) {
        markNotSent(tx, intentKey, reason, '送出前檢查未通過');
        return { ok: false, reason, ...tx.finish() };
    }
    tx.emit({ t: 'dispatchStarted', intentKey, at: tx.now });
    return { ok: true, ...tx.finish() };
}

/** dispatchStarted 落盤後、呼叫券商前：只看全部暫停、環境與世代編號 */
export function finalCheck(state: State, intentKey: IntentKey, g: Gates): ReasonCode | null {
    const intent = own(state.engine.intents, intentKey);
    if (!intent || intent.dispatch !== 'dispatchStarted') return 'planChanged';
    if (state.engine.pausedAll.on || g.pausedAll) return 'pausedAll';
    if (g.safeMode || g.epoch !== intent.epoch) return 'safeMode';
    if (g.send !== 'simulation') return 'sendOff';
    if (g.env !== intent.position.env || g.env !== FIRST_BATCH_SCOPE.env) return 'envMismatch';
    return g.instanceId !== intent.instanceId ? 'instanceChanged' : null;
}

/** 待確認條件的報價；讀不到或不能送時說明原因 */
export function buildOffer(state: State, planId: string, ctx: DraftContext): { ok: true; offer: Omit<ConfirmOffer, 'confirmDigest'> } | Failure {
    const no = (code: Failure['code'], message?: string): Failure => ({ ok: false, code, ...(message ? { message } : {}) });
    const { gates: g, now } = ctx;
    if (!own(state.engine.plans, planId)) return no('NOT_FOUND');
    // 只試算：併入讀到的資料後的狀態不回傳
    const tx = new Tx(state, now);
    const facts = ctx.contracts.find(c => c.contract.code === tx.plan(planId)!.contract.code);
    if (facts) ingest(tx, { gates: g, contract: facts, orders: ctx.orders, positions: ctx.positions });
    const plan = tx.plan(planId)!;
    if (g.safeMode) return no('SAFE_MODE');
    if (plan.status !== 'needsConfirm' || tx.engine.pausedAll.on || g.pausedAll) return no('BAD_STATE');
    if (plan.env !== FIRST_BATCH_SCOPE.env) return no('PRODUCTION_DISABLED');
    if (g.env !== plan.env || g.instanceId === null) return no('ENV_MISMATCH');
    if (now >= (plan.askUntil ?? plan.validity.endAt)) return no('BAD_STATE');
    const exit = plan.action.intent === 'exit';
    if (!exit && tx.engine.entryStopped.on) return no('BAD_STATE', '已停止進場，請先恢復全部');
    if (!exit && entryBlocked(tx.engine, now)) return no('BAD_STATE', REASONS.entryBlocked.text);
    if (exit && browserConflicts(tx.engine, planPosition(plan), g)) return no('BROWSER_CONFLICT');
    if (!facts) return no('FEED_UNAVAILABLE');
    if (sessionBlock(tx, now, facts)) return no('NOT_TRADABLE_NOW');

    const size = sizeOf(tx, plan, null);
    if (size.kind !== 'ok') return no('INSUFFICIENT_POSITION', size.kind !== 'ask' ? undefined : size.reason === 'unknownOutcome' ? UNACCOUNTED_TEXT : REASONS[size.reason].text);
    if (size.lots > ctx.limits.lotsPerOrder) return no('LIMIT_EXCEEDED');
    const pf = priceFacts(tx, facts, null, now);
    if (pf.last === null) return no('FEED_UNAVAILABLE');
    const resolved = resolveOrder(plan.contract, plan.action, size.lots, pf);
    if (!resolved.ok) return no('NOT_TRADABLE_NOW');
    const { limitUp, limitDown } = facts.session;
    const { code } = plan.contract;
    const min = ceilTick(code, pf.last * (1 - OFFER_RANGE_PCT / 100));
    const max = floorTick(code, pf.last * (1 + OFFER_RANGE_PCT / 100));
    return {
        ok: true,
        offer: {
            planId, rev: plan.rev, env: plan.env, instanceId: g.instanceId, orders: [resolved.order], lastPrice: pf.last,
            // 低價股一檔可能超過 1%，至少包含現價
            priceRange: {
                min: Math.max(Math.min(min, pf.last), limitDown ?? 0),
                max: Math.min(Math.max(max, pf.last), limitUp ?? Number.MAX_SAFE_INTEGER),
            },
            expiresAt: now + CONFIRM_TTL_MS,
        },
    };
}
