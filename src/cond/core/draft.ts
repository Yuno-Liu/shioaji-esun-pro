// src/cond/core/draft.ts — fork：建立條件的檢查、試算與說明文字（純函式）。

import type { ContractFacts, DraftContext, Failure } from './contract';
import type { FeatureId, Leaf, LeafResult, OrderPreview, Plan, PlanInput, ResolvedOrder, WarningCode } from './model';
import { FIRST_BATCH_FEATURES, FIRST_BATCH_SCOPE } from './model';
import { isForeignUnderlyingWarrant, isWarrantCode } from '../../lib/contract-market';
import { combine, evalLeaf } from './conditions';
import { browserConflicts, watchedContracts } from './engine';
import { applyOrderList, applyPositions } from './orders';
import { amountOf, resolveOrder } from './pricing';
import { closableOf, LOT_SHARES } from './quantity';
import { canPlanMove, own } from './reducer';
import { emptyQuote, isLive, planPosition, positionId, Tx, type Quote, type State } from './runtime';
import { parsePlanInput } from './schema';
import { ceilTick, floorTick, onTick } from './ticks';
import {
    hhmm, instantOf, isWeekday, minuteOfDay, parseHhmm, STOCK_CLOSE, STOCK_GRACE, STOCK_OPEN, stockDayEnd, taipeiDate,
} from './time';

type Result<T> = ({ ok: true } & T) | Failure;
const no = (code: Failure['code'], field?: string, message?: string, detail?: Failure['detail']): Failure =>
    ({ ok: false, code, ...(field ? { field } : {}), ...(message ? { message } : {}), ...(detail ? { detail } : {}) });

// ───────────────────────── 說明文字 ─────────────────────────

const n = (v: number): string => String(Number(v.toFixed(4)));
const CMP = { gte: '≥', lte: '≤' } as const;
const hold = (sec: number): string => (sec > 0 ? `持續 ${n(sec)} 秒` : '');

export function leafText(l: Leaf): string {
    switch (l.kind) {
        case 'bookLevel': return `${n(l.params.price)} 元${l.params.book === 'bid' ? '委買' : '委賣'}量 ${CMP[l.params.cmp]} ${l.params.volume} 張${hold(l.params.holdSec)}`;
        case 'bookDrop': return `${n(l.params.price)} 元${l.params.book === 'bid' ? '委買' : '委賣'}量在 ${n(l.params.windowSec)} 秒內減少 ${n(l.params.dropPct)}%`;
        case 'bookRatio': return `五檔委買÷委賣 ${CMP[l.params.cmp]} ${n(l.params.ratio)}${hold(l.params.holdSec)}`;
        case 'price': return `成交價${{ touchGte: '≥', touchLte: '≤', crossUp: '突破', crossDown: '跌破' }[l.params.mode]} ${n(l.params.price)} 元`;
        case 'changePct': return `漲跌幅 ${CMP[l.params.cmp]} ${n(l.params.pct)}%`;
        case 'dayExtreme': return `創今日新${l.params.extreme === 'high' ? '高' : '低'}`;
        case 'flatten': return `到 ${l.params.time} 出清`;
        case 'atTime': return `到 ${taipeiDate(l.params.at)} ${hhmm(l.params.at)}`;
        case 'dayVolume': return `當日總量 ≥ ${l.params.volume} 張`;
        default: return l.kind;
    }
}

function priceText(p: Plan['action']['price']): string {
    switch (p.kind) {
        case 'market': return '市價';
        case 'limitUp': return '漲停價';
        case 'limitDown': return '跌停價';
        case 'fixed': return `限價 ${n(p.price)} 元`;
        case 'limitOffset': {
            const base = { trigger: '觸發價', last: '最新價', bid1: '最佳買價', ask1: '最佳賣價' }[p.base];
            return p.ticks === 0 ? `限價（${base}）` : `限價（${base}${p.ticks > 0 ? '加' : '減'} ${Math.abs(p.ticks)} 檔）`;
        }
    }
}

export function planSentence(p: Plan): string {
    const qty = p.action.quantity === 'allClosable' ? '全部可賣張數' : `${p.action.quantity} 張`;
    const send = p.onFire === 'send' ? '自動' : '先問你，確認後';
    return `${p.contract.name || p.contract.code}：當${p.rule.all.map(leafText).join('，且')}時，${send}以${priceText(p.action.price)}${p.action.side === 'Buy' ? '買進' : '賣出'} ${qty}（有效到 ${taipeiDate(p.validity.endAt)} ${hhmm(p.validity.endAt)}）`;
}

// ───────────────────────── 檢查 ─────────────────────────

function featureProblem(input: PlanInput, i: number, enabled: ReadonlySet<FeatureId>): Failure | null {
    const at = (f: string) => `plans[${i}].${f}`;
    const off = (field: string, feature: string) => no('FEATURE_NOT_ENABLED', at(field), undefined, { feature });
    for (const [j, l] of input.rule.all.entries()) {
        if (!enabled.has(l.kind)) return off(`rule.all[${j}].kind`, l.kind);
        if (l.contract.code !== input.contract.code || l.contract.securityType !== input.contract.securityType) return off(`rule.all[${j}].contract`, 'otherSymbol');
    }
    if (input.rule.all.length > 1 && !enabled.has('and')) return off('rule.all', 'and');
    if (input.protect) return off('protect', 'protect');
    const { contract: c, action: a, validity: v } = input;
    if (c.securityType !== FIRST_BATCH_SCOPE.securityType || (c.exchange !== 'TSE' && c.exchange !== 'OTC')) return off('contract', c.securityType);
    if (a.lot !== FIRST_BATCH_SCOPE.lot) return off('action.lot', a.lot);
    if (a.cond !== FIRST_BATCH_SCOPE.cond || a.daytradeShort) return off('action.cond', a.daytradeShort ? 'daytradeShort' : a.cond);
    // 現股只有買進建立、賣出出場
    if ((a.intent === 'entry') !== (a.side === 'Buy')) return off('action.side', 'short');
    if (v.kind === 'date' && v.session !== 'day') return off('validity.session', 'night');
    return null;
}

function contentProblem(input: PlanInput, i: number, facts: ContractFacts, now: number, endAt: number, limits: DraftContext['limits']): Failure | null {
    const bad = (field: string, message: string) => no('INVALID_INPUT', `plans[${i}].${field}`, message);
    const { action: a } = input;
    const { code } = input.contract;
    if (input.validity.kind === 'date') {
        if (!isWeekday(instantOf(input.validity.date, 0))) return bad('validity.date', '不是交易日');
        if (endAt - now > limits.validityDays * 86_400_000) return no('LIMIT_EXCEEDED', `plans[${i}].validity.date`, `最長 ${limits.validityDays} 天`);
    }
    if (endAt <= now) return bad('validity', '有效期限已過');
    if (a.quantity === 'allClosable' && a.intent === 'entry') return bad('action.quantity', '進場要指定張數');
    if (typeof a.quantity === 'number' && a.quantity > limits.lotsPerOrder) return no('LIMIT_EXCEEDED', `plans[${i}].action.quantity`, `每筆最多 ${limits.lotsPerOrder} 張`);
    if (a.price.kind === 'fixed' && !onTick(code, a.price.price)) return bad('action.price.price', '價格不在升降單位上');
    if (a.price.kind === 'market' && isWarrantCode(code) && isForeignUnderlyingWarrant(code)) return bad('action.price', '外國標的權證不能下市價單');
    for (const [j, l] of input.rule.all.entries()) {
        const field = `rule.all[${j}].params`;
        if ((l.kind === 'bookLevel' || l.kind === 'bookDrop') && !onTick(code, l.params.price)) return bad(`${field}.price`, '價格不在升降單位上，五檔不會出現這個價位');
        if (l.kind === 'flatten') {
            if (a.intent !== 'exit') return bad(`${field}`, '收盤前出清只能用於出場');
            const m = parseHhmm(l.params.time)!;
            if (m < STOCK_OPEN || m >= STOCK_CLOSE) return bad(`${field}.time`, '時間要在 09:00～13:30 之間');
        }
        if (l.kind === 'atTime') {
            const m = minuteOfDay(l.params.at);
            if (l.params.at <= now || l.params.at >= endAt) return bad(`${field}.at`, '時間要在現在之後、有效期限之前');
            if (!isWeekday(l.params.at) || m < STOCK_OPEN || m >= STOCK_CLOSE) return bad(`${field}.at`, '時間要在交易日 09:00～13:30 之間');
        }
    }
    if (facts.contract.code !== code) return bad('contract.code', '商品資料不符');
    return null;
}

/** 進場護欄：有到價條件時以設定價 ±pct% 為準，使用者只能再收窄 */
function withEntryGuard(input: PlanInput, pct: number): PlanInput['action'] {
    const a = input.action;
    const leaf = input.rule.all.find(l => l.kind === 'price');
    if (a.intent !== 'entry' || leaf?.kind !== 'price') return a;
    const { code } = input.contract;
    const p = leaf.params.price;
    const lo = ceilTick(code, p * (1 - pct / 100));
    const hi = floorTick(code, p * (1 + pct / 100));
    return { ...a, guard: { min: Math.max(lo, a.guard.min ?? lo), max: Math.min(hi, a.guard.max ?? hi) } };
}

// ───────────────────────── 試算 ─────────────────────────

/** 引擎已有行情就用行情；沒有時只用商品資料的最新價判斷到價與漲跌幅 */
export function previewLeaves(quote: Quote, plan: Pick<Plan, 'rule'>, facts: ContractFacts, now: number): LeafResult[] {
    const q: Quote = quote.trade || quote.book ? quote : emptyQuote();
    const day = taipeiDate(now);
    const usable = facts.last !== null && facts.session.tradingDay === day;
    return plan.rule.all.map(leaf => {
        const byLast = (leaf.kind === 'price' || leaf.kind === 'changePct') && q.trade?.day !== day && usable && facts.session.tradedToday;
        const env = byLast
            ? { ...q, tradeTrial: false, trade: { seq: 1, day, at: now, arrived: now, close: facts.last!, volume: 0, totalVolume: 0, high: facts.last!, low: facts.last! } }
            : q;
        return evalLeaf(leaf, undefined, { now, quote: env, session: facts.session, gap: null }).result;
    });
}

function worstAmount(order: ResolvedOrder, facts: ContractFacts): number | null {
    const { limitUp, limitDown } = facts.session;
    if (order.side === 'Buy') return amountOf(order, facts.last, limitUp);
    const price = order.priceType === 'LMT' ? order.price : limitDown;
    return price === null ? null : price * order.quantity * LOT_SHARES;
}

function previewOf(tx: Tx, plan: Plan, facts: ContractFacts, ctx: DraftContext, siblings: Plan[]): Result<{ preview: OrderPreview }> {
    const a = plan.action;
    const exit = a.intent === 'exit';
    const position = planPosition(plan);
    const closable = exit ? closableOf(tx.engine, tx.rt, position) : null;
    const lots = Math.floor((closable?.available ?? 0) / LOT_SHARES);
    if (closable) {
        if (closable.available === null) return no('INSUFFICIENT_POSITION', 'action.quantity', '讀不到庫存，無法確認可賣數量');
        if (lots < 1 || (typeof a.quantity === 'number' && a.quantity > lots)) {
            return no('INSUFFICIENT_POSITION', 'action.quantity', undefined, { available: closable.available, held: closable.held });
        }
        if (a.quantity === 'allClosable' && lots > ctx.limits.lotsPerOrder) return no('LIMIT_EXCEEDED', 'action.quantity', `每筆最多 ${ctx.limits.lotsPerOrder} 張，請指定張數`);
    }
    const quantity = a.quantity === 'allClosable' ? lots : a.quantity;
    const priceLeaf = plan.rule.all.find(l => l.kind === 'price');
    const trigger = priceLeaf?.kind === 'price' ? priceLeaf.params.price : facts.last;
    const resolved = resolveOrder(plan.contract, a, quantity, {
        last: facts.last, bid1: facts.bid1, ask1: facts.ask1, trigger, session: facts.session, auction: false,
    });
    const orders = resolved.ok ? [resolved.order] : [];
    const amount = resolved.ok ? amountOf(resolved.order, facts.last, facts.session.limitUp) : null;
    // 只限制進場；出場已受庫存與張數限制
    if (!exit && amount !== null && amount > ctx.limits.amountPerOrder) {
        return no('LIMIT_EXCEEDED', 'action.quantity', `每筆進場金額上限 ${ctx.limits.amountPerOrder} 元`, { amount });
    }
    const leaves = previewLeaves(tx.quote(plan.contract.code), plan, facts, ctx.now);
    const samePosition = (p: Plan) => p.id !== plan.id && p.action.intent === 'exit' && positionId(planPosition(p)) === positionId(position);
    const warnings: WarningCode[] = [];
    const warn = (on: boolean, w: WarningCode) => { if (on) warnings.push(w); };
    warn(combine(leaves).value === 'true', 'alreadyTrue');
    warn(!!closable && closable.oddShares > 0 && quantity >= lots, 'oddSharesNotSold');
    warn(exit && facts.dayTrade !== true, 'noDaytrade');
    warn(a.price.kind === 'limitOffset' || a.price.kind === 'fixed', 'limitMayNotFill');
    warn(exit && a.price.kind === 'market', 'closingAuction');
    warn(exit && [...tx.livePlans(), ...siblings].some(p => p.id !== plan.replaces && samePosition(p)), 'sharedPosition');
    warn(plan.onFire === 'ask', 'askOnly');
    warn(ctx.gates.send === 'off', 'shadowMode');
    warn(plan.rule.all.some(l => l.kind === 'bookDrop' || (l.kind === 'bookLevel' && l.params.cmp === 'lte')), 'askWhenEmpty');
    return {
        ok: true,
        preview: { plan, sentence: planSentence(plan), orders, worstAmount: resolved.ok ? worstAmount(resolved.order, facts) : null, leaves, closable, warnings },
    };
}

export function buildDraft(
    state: State,
    input: { plans: PlanInput[]; group: 'none' | 'oco' | 'ladder'; replaces: string | null },
    ctx: DraftContext,
): { ok: true; plans: Plan[]; previews: OrderPreview[] } | Failure {
    const { now, gates, limits } = ctx;
    if (gates.safeMode) return no('SAFE_MODE');
    if (gates.env === 'production') return no('PRODUCTION_DISABLED');
    if (input.group !== 'none') return no('FEATURE_NOT_ENABLED', 'group', undefined, { feature: input.group });
    if (input.plans.length < 1 || input.plans.length > 5) return no('INVALID_INPUT', 'plans');
    const enabled = new Set(ctx.features.filter(f => FIRST_BATCH_FEATURES.includes(f)));

    if (input.replaces !== null) {
        const old = own(state.engine.plans, input.replaces);
        if (!old) return no('NOT_FOUND', 'replaces');
        if (old.status === 'firing') return no('ALREADY_DISPATCHED', 'replaces');
        if (!canPlanMove(old.status, 'cancelled')) return no('BAD_STATE', 'replaces');
    }

    // 只試算：併入讀到的庫存與委託，狀態不回傳
    const tx = new Tx(state, now);
    if (ctx.orders && gates.instanceId) applyOrderList(tx, gates.instanceId, ctx.orders);
    if (ctx.positions) applyPositions(tx, ctx.positions);

    const plans: Plan[] = [];
    for (const [i, raw] of input.plans.entries()) {
        const parsed = parsePlanInput(raw);
        if (!parsed.ok) return no('INVALID_INPUT', `plans[${i}].${parsed.field}`, parsed.message);
        const p = parsed.value;
        const off = featureProblem(p, i, enabled);
        if (off) return off;
        const view = ctx.accounts.find(x => x.account.key === p.accountKey);
        if (!view || !view.usable) return no('NOT_FOUND', `plans[${i}].accountKey`, '找不到可用的帳戶');
        if (view.account.broker !== FIRST_BATCH_SCOPE.broker || view.account.kind !== 'S') return no('FEATURE_NOT_ENABLED', `plans[${i}].accountKey`);
        if (view.env === 'production') return no('PRODUCTION_DISABLED');
        if (view.env !== FIRST_BATCH_SCOPE.env || gates.env !== view.env) return no('ENV_MISMATCH');
        const facts = ctx.contracts.find(c => c.contract.code === p.contract.code);
        if (!facts) return no('FEED_UNAVAILABLE', `plans[${i}].contract`);
        if (facts.contract.securityType !== p.contract.securityType || facts.contract.exchange !== p.contract.exchange) return no('INVALID_INPUT', `plans[${i}].contract`, '商品資料不符');
        const endAt = p.validity.kind === 'today' ? stockDayEnd(now) : instantOf(p.validity.date, STOCK_CLOSE);
        const problem = contentProblem(p, i, facts, now, endAt, limits);
        if (problem) return problem;
        const action = withEntryGuard(p, limits.entryGuardPct);
        if (action.guard.min !== null && action.guard.max !== null && action.guard.min > action.guard.max) {
            return no('INVALID_INPUT', `plans[${i}].action.guard`, `價格範圍要與觸發價 ±${limits.entryGuardPct}% 重疊`);
        }
        const id = ctx.ids[i];
        if (!id) throw new Error('buildDraft() 的 ids 不足');
        // 收盤後到隔天開盤前建立：最新價就是前一日收盤，供下一個交易日比對參考價
        const offHours = !isWeekday(now) || minuteOfDay(now) >= STOCK_GRACE || minuteOfDay(now) < STOCK_OPEN;
        plans.push({
            id, rev: 0, env: view.env, account: view.account, contract: facts.contract, status: 'draft', reason: null, askUntil: null, result: null,
            validity: { kind: p.validity.kind, endAt, session: 'day' },
            // 條件商品與下單商品相同（otherSymbol 尚未開放），統一用伺服器讀到的商品資料
            rule: { all: p.rule.all.map(l => ({ ...l, contract: facts.contract }) as Leaf) },
            onFire: p.onFire, action, protect: null, group: null, replaces: input.replaces, note: p.note, digest: '',
            createdAt: now, updatedAt: now, inputGuard: p.action.guard, alert: null,
            lastClose: offHours && facts.last !== null ? { date: taipeiDate(now), price: facts.last } : null,
        });
    }

    const replaced = (p: Plan) => p.id === input.replaces;
    const live = Object.values(state.engine.plans).filter(p => isLive(p) && !replaced(p));
    if (live.length + plans.length > limits.activePlans) return no('LIMIT_EXCEEDED', 'plans', `最多 ${limits.activePlans} 個啟用中的條件`);
    const codes = new Set([...watchedContracts({ ...state.engine, plans: Object.fromEntries(live.map(p => [p.id, p])) }).map(c => c.code), ...plans.map(p => p.contract.code)]);
    if (codes.size > limits.watchedSymbols) return no('LIMIT_EXCEEDED', 'plans', `最多監看 ${limits.watchedSymbols} 檔商品`);

    const previews: OrderPreview[] = [];
    for (const [i, plan] of plans.entries()) {
        if (plan.action.intent === 'exit' && browserConflicts(state.engine, planPosition(plan), gates)) return no('BROWSER_CONFLICT', `plans[${i}]`);
        const r = previewOf(tx, plan, ctx.contracts.find(c => c.contract.code === plan.contract.code)!, ctx, plans);
        if (!r.ok) return { ...r, ...(r.field ? { field: `plans[${i}].${r.field}` } : {}) };
        previews.push(r.preview);
    }
    return { ok: true, plans, previews };
}

/** 鍵排序後的 JSON：物件欄位順序不影響結果 */
function stable(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(stable);
    if (typeof v !== 'object' || v === null) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, stable(x)]));
}

export function canonicalPlan(p: Plan): string {
    const { id, env, account, contract, validity, rule, onFire, action, inputGuard, protect, group, replaces, note } = p;
    return JSON.stringify(stable({ id, env, account, contract, validity, rule, onFire, action, inputGuard, protect, group, replaces, note }));
}

