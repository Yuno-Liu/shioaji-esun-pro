// src/cond/core/engine.ts — fork：監看、觸發與狀態轉移（純函式）。規則見 docs/fork/conditional-orders.md §4、§5、§6.3、§6.4。

import type { CoreResult } from './contract';
import type {
    BookLevel, BrowserDigest, CoreCommand, CoreInput, FeedGap, Gates, Leaf, LeafResult, MarketEvent, Plan, PositionKey, ReasonCode, SessionInfo,
} from './model';
import { CLOCK_SKEW_MS, FEED_VERIFY_MS, FIRST_BATCH_SCOPE, LONG_GAP_MS, PRUNE_AFTER_MS } from './model';
import { combine, evalLeaf } from './conditions';
import {
    applyCancelProgress, applyDecision, applyOrderList, applyOutcome, applyPositions, applyReport, dropPrepared, expireOrders, markNotSent, pauseEverything, requestCancel, settle, sync,
} from './orders';
import { canPlanMove, isOver, own } from './reducer';
import {
    gapAlwaysAsks, gapOpenFor, intentsOf, planCodes, planPosition, Tx, type PlanGap, type Runtime, type State,
} from './runtime';
import { samePrice } from './ticks';
import { inWatchHours, isWeekday, minuteOfDay, STOCK_CLOSE, STOCK_GRACE, STOCK_OPEN, taipeiDate, watchMs } from './time';

/** 連續 3 次核對都補不回訂閱（每 5 秒一次）就標示行情中斷 */
export const FEED_DOWN_MS = 3 * FEED_VERIFY_MS;
/** 伺服器一直沒有回來呼叫 prepare() 時，不可無聲卡住 */
export const PREPARE_TIMEOUT_MS = 30_000;

const GROUP_PAUSES: readonly ReasonCode[] = ['pausedAll', 'riskLocked', 'instanceChanged'];
const isTimeLeaf = (l: Leaf): boolean => l.kind === 'flatten' || l.kind === 'atTime';

// ───────────────────────── 監看清單 ─────────────────────────

export function watchedContracts(engine: State['engine']): Plan['contract'][] {
    const out = new Map<string, Plan['contract']>();
    for (const p of Object.values(engine.plans)) {
        if (['draft', 'done', 'expired', 'cancelled'].includes(p.status)) continue;
        for (const c of [p.contract, ...p.rule.all.map(l => l.contract)]) if (!out.has(c.code)) out.set(c.code, c);
    }
    return [...out.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
}

export function refreshWatch(tx: Tx): void {
    const contracts = watchedContracts(tx.engine);
    const key = contracts.map(c => c.code).join(',');
    if (key === tx.rt.watchedKey) return;
    // 停止監看後就收不到行情：丟掉舊報價，之後再監看時才不會把它當成最新價或今天的收盤
    const codes = new Set(contracts.map(c => c.code));
    const quotes = Object.fromEntries(Object.entries(tx.rt.quotes).filter(([code]) => codes.has(code)));
    tx.patch({ watchedKey: key, quotes });
    tx.effect({ type: 'watch', contracts });
}

// ───────────────────────── 暫時無法監看 ─────────────────────────

/** 瀏覽器的停損停利是否可能與這個部位相同；租約過期不算解除。測試模式不會送單，沒有衝突 */
export function browserConflicts(engine: State['engine'], p: PositionKey, gates: Gates | null): boolean {
    if (!gates || gates.send === 'off') return false;
    return Object.values(engine.browsers).some(b => (b.exits ?? []).some(x =>
        x.env === p.env && x.accountKey === p.accountKey
        && (x.code === null || x.code === p.code)
        && (x.side === null || x.side === p.exitSide)
        && (x.cond === null || x.cond === p.cond)));
}

/** 任一瀏覽器回報當日虧損達上限；只在回報當天收盤前有效，瀏覽器關掉後不會永久擋住 */
export const entryBlocked = (engine: State['engine'], now: number): boolean =>
    minuteOfDay(now) < STOCK_CLOSE && Object.values(engine.browsers).some(b => b.entryBlocked && taipeiDate(b.receivedAt) === taipeiDate(now));

/** 參考價要等於引擎記錄的前一日收盤；建立當天不用比。null：還沒有讀到當天的參考價 */
function referenceOk(plan: Plan, info: SessionInfo | undefined): boolean | null {
    if (!info) return null;
    if (info.tradingDay <= taipeiDate(plan.createdAt)) return true;
    const { lastClose } = plan;
    // 日期相同：今天已由使用者確認過，或今天的收盤已記錄
    if (lastClose?.date === info.tradingDay) return true;
    if (info.reference === null) return null;
    return info.referenceCheck !== 'changed' && !!lastClose && lastClose.date < info.tradingDay
        && samePrice(info.reference, lastClose.price);
}

function holdReason(tx: Tx, plan: Plan): ReasonCode | null {
    const g = tx.rt.gates;
    if (plan.env !== FIRST_BATCH_SCOPE.env) return 'productionBlocked';
    if (g && g.env !== plan.env) return 'envMismatch';
    if (plan.action.intent === 'exit' ? browserConflicts(tx.engine, planPosition(plan), g) : entryBlocked(tx.engine, tx.now)) {
        return plan.action.intent === 'exit' ? 'browserConflict' : 'entryBlocked';
    }
    const info = own(tx.rt.sessions, plan.contract.code);
    const ref = referenceOk(plan, info);
    // 午夜換日到合約更新之間讀不到是正常的：開盤前維持原狀，開盤後仍讀不到才停
    const since = own(tx.rt.sessionMissing, plan.contract.code);
    const late = isWeekday(tx.now) && minuteOfDay(tx.now) >= STOCK_OPEN && (!!info || (since !== undefined && tx.now - since >= FEED_DOWN_MS));
    if (ref === false || (ref === null && (late || (plan.status === 'held' && plan.reason === 'referenceChanged')))) return 'referenceChanged';
    if (g && !g.webReachable) return 'webUnreachable';
    if (g && plan.rule.all.some(isTimeLeaf) && Math.abs(g.clockSkewMs ?? 0) > CLOCK_SKEW_MS) return 'clockBad';
    if (planCodes(plan).some(c => { const gap = gapOpenFor(tx.rt, c); return !!gap && tx.now - gap.openedAt >= FEED_DOWN_MS; })) return 'feedDown';
    return null;
}

/** 依目前環境更新 armed／held；恢復時套用缺口規則 */
function recheckHold(tx: Tx, id: string): void {
    let plan = tx.plan(id)!;
    if (plan.status !== 'armed' && plan.status !== 'held') return;
    const why = holdReason(tx, plan);
    if (plan.status === 'held') {
        // 還沒收到執行環境之前，不可當成原因已消失
        if (why === plan.reason || (why === null && tx.rt.gates === null)) return;
        const since = plan.updatedAt;
        const wasFeed = plan.reason === 'feedDown';
        tx.move(id, 'armed', null);
        // 行情中斷本身已有缺口紀錄，依長短處理；其他原因視為停下後恢復。盤外恢復、停下後也沒有成交的，沒有錯過任何價格
        const missed = inWatchHours(tx.now) || (tx.quote(plan.contract.code).lastTradeAt ?? 0) >= since;
        if (!wasFeed && missed) tx.addGap(id, { kind: 'resume', from: since, to: tx.now });
        plan = tx.plan(id)!;
    }
    if (why !== null) tx.move(id, 'held', why);
}

export function recheckHolds(tx: Tx): void {
    for (const p of tx.livePlans()) recheckHold(tx, p.id);
}

// ───────────────────────── 判斷與觸發 ─────────────────────────

function evaluatePlan(tx: Tx, id: string): void {
    const plan = tx.plan(id);
    if (!plan || plan.status !== 'armed' || tx.mem(id).pending) return;
    if (tx.engine.pausedAll.on || !tx.rt.gates || tx.rt.gates.safeMode || tx.rt.gates.pausedAll) return;
    if (planCodes(plan).some(c => gapOpenFor(tx.rt, c))) return;
    // 第一筆成交可能比時鐘事件先到：還沒確認過今天的參考價就不判斷
    if (referenceOk(plan, own(tx.rt.sessions, plan.contract.code)) !== true) return recheckHold(tx, id);
    // 有過 intent 的條件不會再自動觸發
    if (intentsOf(tx.engine, id).length > 0) return;

    const { gap, leaves } = tx.mem(id);
    const next = { ...leaves };
    const evals = plan.rule.all.map(leaf => {
        const e = evalLeaf(leaf, own(leaves, leaf.id), {
            now: tx.now, gap, quote: tx.quote(leaf.contract.code), session: own(tx.rt.sessions, leaf.contract.code) ?? null,
        });
        next[leaf.id] = e.mem;
        return e;
    });
    tx.setMem(id, { leaves: next });
    plan.rule.all.forEach((leaf, i) => {
        const value = evals[i]!.sawOther;
        if (value !== null) tx.emit({ t: 'extreme', planId: id, leafId: leaf.id, value, at: tx.now });
    });

    const results = evals.map(e => e.result);
    let crossed: PlanGap | null = null;
    if (gap) {
        if (evals.some(e => e.level === 'false')) tx.setGap(id, null);
        else if (evals.every(e => e.level === 'true')) crossed = gap;
        else return;
    }
    const all = combine(results);
    if (all.value === 'true') fire(tx, plan, results, all.ask, crossed);
}

function fire(tx: Tx, plan: Plan, results: LeafResult[], leafAsk: ReasonCode | null, gap: PlanGap | null): void {
    const trade = tx.quote(plan.contract.code).trade;
    const closing = minuteOfDay(Math.max(tx.now, trade?.at ?? 0)) >= STOCK_CLOSE;
    const gapAsk = gap !== null && (plan.action.intent === 'entry' || gapAlwaysAsks(gap.kinds) || watchMs(gap.from, gap.to) > LONG_GAP_MS);
    const ask: ReasonCode | null = closing ? 'closingTrade' : gapAsk ? 'crossedInGap' : leafAsk ?? (plan.onFire === 'ask' ? 'askFirst' : null);
    tx.emit({ t: 'planFired', planId: plan.id, at: tx.now, leaves: results });
    if (ask) {
        tx.move(plan.id, 'needsConfirm', ask);
        return;
    }
    tx.setGap(plan.id, null);
    tx.setMem(plan.id, {
        pending: { attempt: 1, at: tx.now, confirmed: false, triggerPrice: trade?.close ?? null, freshAfter: gap ? gap.to : null },
    });
    tx.effect({ type: 'prepare', planId: plan.id, attempt: 1, priority: plan.action.intent });
}

function evaluateAll(tx: Tx, code: string | null): void {
    for (const p of tx.livePlans()) if (p.status === 'armed' && (code === null || planCodes(p).includes(code))) evaluatePlan(tx, p.id);
}

// ───────────────────────── 行情 ─────────────────────────

const sorted = (levels: BookLevel[], dir: 1 | -1): BookLevel[] =>
    levels.filter(l => l.price > 0).sort((a, b) => dir * (a.price - b.price));

function onMarket(tx: Tx, ev: MarketEvent): void {
    if (ev.type === 'index') return;
    const q = tx.quote(ev.code);
    const { now } = tx;
    if (ev.type === 'trade') {
        if (ev.simulated) tx.setQuote(ev.code, { tradeTrial: true, bookTrial: true });
        // 開盤前與盤後定價的成交不屬於這個時段；較舊的成交不可蓋掉較新的
        else if (ev.close > 0 && inWatchHours(ev.at) && taipeiDate(ev.at) === taipeiDate(now) && !(q.trade && ev.at < q.trade.at)) {
            tx.setQuote(ev.code, {
                tradeTrial: false,
                lastTradeAt: ev.at,
                trade: {
                    seq: (q.trade?.seq ?? 0) + 1, day: taipeiDate(ev.at), at: ev.at, arrived: now,
                    close: ev.close, volume: ev.volume, totalVolume: ev.totalVolume, high: ev.high, low: ev.low,
                },
            });
        } else return;
    } else if (ev.simulated) tx.setQuote(ev.code, { bookTrial: true });
    else {
        if (q.book && ev.at < q.book.at) return;
        const empty = ev.bids.every(l => l.volume <= 0) && ev.asks.every(l => l.volume <= 0);
        tx.setQuote(ev.code, {
            bookTrial: false,
            emptySince: empty ? q.emptySince ?? now : null,
            book: { seq: (q.book?.seq ?? 0) + 1, day: taipeiDate(ev.at), at: ev.at, arrived: now, bids: sorted(ev.bids, -1), asks: sorted(ev.asks, 1) },
        });
    }
    evaluateAll(tx, ev.code);
}

export function onSession(tx: Tx, code: string, info: SessionInfo): void {
    const prev = own(tx.rt.sessions, code);
    tx.patch({ sessions: { ...tx.rt.sessions, [code]: info } });
    if (prev && prev.tradingDay !== info.tradingDay) {
        // 新交易日的行情可能比商品資料先到，只清掉舊的
        const q = tx.quote(code);
        const fresh = <T extends { day: string }>(x: T | null): T | null => (x?.day === info.tradingDay ? x : null);
        tx.setQuote(code, { trade: fresh(q.trade), book: fresh(q.book), emptySince: null });
        for (const p of tx.livePlans()) if (planCodes(p).includes(code)) tx.resetVolatile(p.id);
    }
}

function onGap(tx: Tx, input: Extract<CoreInput, { type: 'gapOpened' | 'gapClosed' }>): void {
    const code = input.contract?.code ?? null;
    const { gap } = input;
    const others = tx.rt.gaps.filter(g => !(g.kind === gap.kind && (code === null || g.code === code)));
    let record: FeedGap;
    if (input.type === 'gapOpened') {
        const cur = tx.rt.gaps.find(g => g.kind === gap.kind && g.code === code);
        const openedAt = cur?.openedAt ?? tx.now;
        tx.patch({ gaps: [...others, { code, kind: gap.kind, from: Math.min(cur?.from ?? gap.from, gap.from), openedAt, closedCodes: [] }] });
        record = gap;
    } else {
        const from = Math.min(gap.from, ...tx.rt.gaps.filter(g => g.kind === gap.kind && (code === null || g.code === code || g.code === null)).map(g => g.from));
        // 只關單一商品時，全域缺口對其他商品仍然有效
        tx.patch({ gaps: others.map(g => (code !== null && g.kind === gap.kind && g.code === null ? { ...g, closedCodes: [...g.closedCodes, code] } : g)) });
        record = { kind: gap.kind, from, to: gap.to ?? tx.now };
    }
    for (const p of tx.livePlans()) {
        if ((p.status === 'armed' || p.status === 'held') && (code === null || planCodes(p).includes(code))) tx.addGap(p.id, record);
    }
}

// ───────────────────────── 環境與時鐘 ─────────────────────────

export function onGates(tx: Tx, gates: Gates): void {
    const before = tx.rt.instanceId;
    tx.patch({ gates, instanceId: gates.instanceId ?? before });
    if (before !== null && gates.instanceId !== null && gates.instanceId !== before) {
        for (const p of tx.livePlans()) tx.addGap(p.id, { kind: 'instance', from: tx.now, to: tx.now });
        // 盤外換程序、又沒有任何未結的委託：不會錯過成交，也沒有失效的委託編號，不必停下隔天的停損
        const open = Object.values(tx.engine.intents).some(i => ['prepared', 'dispatchStarted', 'unknown'].includes(i.dispatch) || (i.dispatch === 'accepted' && !i.progress.terminal));
        if (open || inWatchHours(tx.now)) pauseEverything(tx, 'instanceChanged');
    }
}

/** 開盤後合約資料一直讀不到的商品：剛啟用或剛啟動時稍等，太久才停下（holdReason） */
function trackSessions(tx: Tx): void {
    const open = isWeekday(tx.now) && minuteOfDay(tx.now) >= STOCK_OPEN;
    const codes = open ? tx.livePlans().map(p => p.contract.code).filter(c => !own(tx.rt.sessions, c)) : [];
    const { sessionMissing: cur } = tx.rt;
    if (codes.length || Object.keys(cur).length) tx.patch({ sessionMissing: Object.fromEntries(codes.map(c => [c, own(cur, c) ?? tx.now])) });
}

function expirePlans(tx: Tx): void {
    for (const p of tx.livePlans()) {
        if (p.status === 'firing') continue;
        if (p.status === 'needsConfirm') {
            if (tx.now >= (p.askUntil ?? p.validity.endAt)) tx.move(p.id, 'expired', 'expired');
            continue;
        }
        // 收盤成交可能晚幾分鐘才到，armed 多留到 13:35 才到期；這段期間成立只會詢問，不會送單
        const grace = p.status === 'armed' ? (STOCK_GRACE - STOCK_CLOSE) * 60_000 : 0;
        if (tx.now >= p.validity.endAt + grace) tx.move(p.id, 'expired', 'expired');
    }
}

/**
 * 收盤後記下當日收盤，供下一個交易日比對參考價。
 * 只用收盤後讀到的快照：手上最後一筆成交可能停在斷線或停止監看之前。
 */
function recordCloses(tx: Tx): void {
    if (minuteOfDay(tx.now) < STOCK_GRACE) return;
    const today = taipeiDate(tx.now);
    for (const p of tx.livePlans()) {
        const close = own(tx.rt.sessions, p.contract.code)?.close;
        if (close?.date !== today || p.validity.endAt <= tx.now) continue;
        if (p.lastClose?.date === today && samePrice(p.lastClose.price, close.price)) continue;
        tx.emit({ t: 'lastClose', planId: p.id, date: today, price: close.price });
    }
}

/** 換日時清除早已結束的條件；仍有不明委託、還在監看標記或有提醒沒看過的留著 */
function prune(tx: Tx): void {
    const today = taipeiDate(tx.now);
    if (tx.rt.prunedOn === today) return;
    tx.patch({ prunedOn: today });
    const planIds = Object.values(tx.engine.plans).filter(p => isOver(p) && !p.alert && tx.now - p.updatedAt > PRUNE_AFTER_MS
        && intentsOf(tx.engine, p.id).every(i => (i.watchTagUntil ?? 0) < tx.now
            && (i.dispatch === 'accepted' ? i.progress.terminal : !['prepared', 'dispatchStarted', 'unknown'].includes(i.dispatch)))).map(p => p.id);
    if (planIds.length) tx.emit({ t: 'pruned', planIds });
}

function dropStalePending(tx: Tx): void {
    for (const p of tx.livePlans()) {
        const { pending } = tx.mem(p.id);
        if (!pending || tx.now - pending.at <= PREPARE_TIMEOUT_MS) continue;
        if (pending.confirmed) tx.setMem(p.id, { pending: null });
        else tx.move(p.id, 'needsConfirm', p.action.intent === 'exit' ? 'exitNotSent' : 'ordersUnreadable');
    }
}

// ───────────────────────── 使用者指令 ─────────────────────────

const inScope = (p: Plan): boolean =>
    p.env === FIRST_BATCH_SCOPE.env && p.account.broker === FIRST_BATCH_SCOPE.broker && p.contract.securityType === FIRST_BATCH_SCOPE.securityType
    && p.action.lot === FIRST_BATCH_SCOPE.lot && p.action.cond === FIRST_BATCH_SCOPE.cond;

function arm(tx: Tx, plans: Plan[]): void {
    // 重複啟用回目前狀態；要取代的條件已經送出就整批不啟用，避免兩邊都送
    if (plans.some(p => tx.plan(p.id) || p.status !== 'draft' || !inScope(p) || p.validity.endAt <= tx.now)) return;
    const replaced = [...new Set(plans.flatMap(p => (p.replaces ? [p.replaces] : [])))];
    if (replaced.some(id => { const old = tx.plan(id); return !old || !canPlanMove(old.status, 'cancelled'); })) return;
    for (const p of plans) {
        tx.emit({ t: 'planArmed', plan: { ...p, status: 'armed', rev: p.rev + 1, reason: null, result: null, askUntil: null, updatedAt: tx.now } });
    }
    // 舊的放在後面：寫到一半中斷時，recover() 會補取消
    for (const id of replaced) tx.move(id, 'cancelled', 'planChanged');
    if (tx.engine.pausedAll.on) for (const p of plans) tx.move(p.id, 'paused', 'pausedAll');
}

function resumeOne(tx: Tx, id: string, since: number): void {
    if (tx.move(id, 'armed', null)) tx.addGap(id, { kind: 'resume', from: since, to: tx.now });
}

function onCommand(tx: Tx, c: CoreCommand): void {
    switch (c.op) {
        case 'arm': return arm(tx, c.plans);
        case 'pause':
            if (tx.plan(c.planId)?.status === 'firing') dropPrepared(tx, c.planId, 'userPaused', false);
            else tx.move(c.planId, 'paused', 'userPaused');
            return;
        case 'cancel':
            if (tx.plan(c.planId)?.status === 'firing') dropPrepared(tx, c.planId, 'userPaused', true);
            else tx.move(c.planId, 'cancelled', null);
            return;
        case 'resume': {
            const p = tx.plan(c.planId);
            if (!p || tx.engine.pausedAll.on) return;
            if (p.status === 'paused') return resumeOne(tx, p.id, p.updatedAt);
            const info = own(tx.rt.sessions, p.contract.code);
            if (p.status === 'held' && p.reason === 'referenceChanged' && info && info.reference !== null) {
                // 記下「今天的參考價已確認」，同一天不再詢問
                tx.emit({ t: 'lastClose', planId: p.id, date: info.tradingDay, price: info.reference });
                resumeOne(tx, p.id, p.updatedAt);
            }
            return;
        }
        case 'confirm': {
            const p = tx.plan(c.planId);
            if (p?.status !== 'needsConfirm' || tx.engine.pausedAll.on || tx.mem(p.id).pending) return;
            if (tx.now >= (p.askUntil ?? p.validity.endAt)) return tx.note(p.id, 'expired');
            if (p.action.intent === 'entry' && entryBlocked(tx.engine, tx.now)) return tx.note(p.id, 'entryBlocked');
            const intents = intentsOf(tx.engine, p.id);
            const attempt = (intents.at(-1)?.attempt ?? 0) + 1;
            tx.setMem(p.id, { pending: { attempt, at: tx.now, confirmed: true, triggerPrice: null, freshAfter: null } });
            tx.effect({ type: 'prepare', planId: p.id, attempt, priority: p.action.intent });
            return;
        }
        case 'acknowledge':
            if (tx.plan(c.planId)?.alert) tx.emit({ t: 'alert', planId: c.planId, reason: null });
            return;
        case 'cancelOrder': return requestCancel(tx, c.intentKey);
        case 'resolve': return applyDecision(tx, c.intentKey, c.decision);
        case 'pauseAll': return pauseEverything(tx, c.reason);
        case 'resumeAll': {
            const since = tx.engine.pausedAll.at ?? tx.now;
            if (tx.engine.pausedAll.on) tx.emit({ t: 'pauseAll', on: false, reason: c.reason });
            if (tx.engine.entryStopped.on) tx.emit({ t: 'entryStopped', on: false, reason: c.reason });
            tx.patch({ refusedFrom: tx.now, unknownRun: 0 });
            for (const p of tx.livePlans()) {
                if (p.status === 'paused' && p.reason && GROUP_PAUSES.includes(p.reason)) resumeOne(tx, p.id, Math.min(since, p.updatedAt));
            }
            return;
        }
        case 'browser': {
            const prev = own(tx.engine.browsers, c.digest.clientId);
            // null 表示這個頁面看不到觸價單，不是已移除：保留先前的摘要
            const digest: BrowserDigest = { ...c.digest, exits: c.digest.exits ?? prev?.exits ?? null };
            tx.emit({ t: 'browser', digest });
            // 續租會一直帶 locked：只在剛鎖單時暫停，使用者之後在別處恢復就不再覆蓋
            if (digest.locked && !prev?.locked && !tx.engine.pausedAll.on) pauseEverything(tx, 'riskLocked');
            return;
        }
        case 'dismissBrowser': {
            const b = own(tx.engine.browsers, c.clientId);
            // 使用者只表示停損停利已不存在；還有效的虧損上限不可因此解除
            if (b?.entryBlocked && entryBlocked({ ...tx.engine, browsers: { [c.clientId]: b } }, tx.now)) tx.emit({ t: 'browser', digest: { ...b, exits: [] } });
            else if (b) tx.emit({ t: 'browserDismissed', clientId: c.clientId });
            return;
        }
    }
}

// ───────────────────────── 入口 ─────────────────────────

export function step(state: State, input: CoreInput): CoreResult<Runtime> {
    const tx = new Tx(state, input.now);
    switch (input.type) {
        case 'market':
            // 行情最頻繁：只判斷相關條件，不做其他整理
            onMarket(tx, input.event);
            return tx.finish();
        case 'session': onSession(tx, input.contract.code, input.info); break;
        case 'gapOpened':
        case 'gapClosed': onGap(tx, input); break;
        case 'feedVerified':
            tx.setQuote(input.contract.code, {
                verifiedAt: tx.now, ...(input.bookFresh ? { bookVerifiedAt: tx.now } : {}), ...(input.bookConfirmed ? { confirmedAt: tx.now } : {}),
            });
            evaluateAll(tx, input.contract.code);
            return tx.finish();
        case 'positions': applyPositions(tx, input.snapshots); break;
        case 'gates': onGates(tx, input.gates); break;
        case 'clock':
            trackSessions(tx);
            dropStalePending(tx);
            expireOrders(tx);
            recordCloses(tx);
            prune(tx);
            break;
        case 'command': onCommand(tx, input.command); break;
        case 'dispatchResult': applyOutcome(tx, input.intentKey, input.outcome); break;
        case 'cancelProgress': applyCancelProgress(tx, input.cancelKey, input.status); break;
        case 'orderReport': applyReport(tx, input.report); break;
        case 'orderList': applyOrderList(tx, input.instanceId, input.rows, input.refreshed); break;
    }
    recheckHolds(tx);
    evaluateAll(tx, null);
    expirePlans(tx);
    refreshWatch(tx);
    return tx.finish();
}

/** 重播完成後呼叫一次。伺服器核對完訂閱後，必須以 gapClosed（kind: restart）結束這個缺口才會開始判斷 */
export function recover(state: State, now: number): CoreResult<Runtime> {
    const tx = new Tx(state, now);
    tx.patch({ refusedFrom: now });
    for (const p of tx.livePlans()) if (p.unjudgedGap) tx.setMem(p.id, { gap: p.unjudgedGap });
    // 啟用時寫到一半：新的已在、舊的還沒取消
    for (const p of tx.livePlans()) {
        if (p.replaces && canPlanMove(tx.plan(p.replaces)?.status ?? 'done', 'cancelled')) tx.move(p.replaces, 'cancelled', 'planChanged');
    }
    if (tx.engine.pausedAll.on) pauseEverything(tx, tx.engine.pausedAll.reason ?? 'pausedAll');
    for (const c of Object.values(tx.engine.cancels)) {
        if (c.status === 'prepared') tx.emit({ t: 'cancel', cancel: { ...c, status: 'notSent' } });
        if (c.status === 'dispatchStarted') tx.emit({ t: 'cancel', cancel: { ...c, status: 'unknown' } });
    }
    for (const { key, dispatch } of Object.values(tx.engine.intents)) {
        if (dispatch === 'prepared' && own(tx.engine.intents, key)!.dispatch === 'prepared') markNotSent(tx, key, 'restart', '送出前引擎重新啟動');
        if (dispatch === 'dispatchStarted') applyOutcome(tx, key, { status: 'unknown', code: 'restart', message: '送出後引擎重新啟動，結果不明', ref: null });
    }
    for (const key of Object.keys(tx.engine.intents)) sync(tx, key);
    for (const p of tx.livePlans()) settle(tx, p.id);
    const open = Object.values(tx.engine.intents).filter(i => i.dispatch === 'unknown' || (i.dispatch === 'accepted' && !i.progress.terminal)).map(i => i.key);
    if (open.length) tx.effect({ type: 'reconcile', intentKeys: open });
    // 重啟前就停著、而且跨過交易時段的，記憶體裡的成交時間已經不在：恢復後一律先問
    for (const p of tx.livePlans()) if (p.status === 'held' && watchMs(p.updatedAt, now) > 0) tx.addGap(p.id, { kind: 'resume', from: p.updatedAt, to: now });
    onGap(tx, { type: 'gapOpened', now, contract: null, gap: { kind: 'restart', from: now, to: null } });
    expirePlans(tx);
    refreshWatch(tx);
    return tx.finish();
}
