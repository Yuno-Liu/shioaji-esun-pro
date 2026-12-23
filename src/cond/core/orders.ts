// src/cond/core/orders.ts — fork：送出結果、回報、委託清單對帳與結案。規則見 docs/fork/conditional-orders.md §4.2、§7.3、§7.4。

import type {
    CancelIntent, DispatchOutcome, OrderProgress, OrderRef, OrderReport, OrderRow, PositionSnapshot, ReasonCode, ReconcileResult, ResolveDecision, SendIntent,
} from './model';
import { fillKey } from './model';
import { mergeProgress, sameJson } from './progress';
import { canRelease, reservationOf, rowIds, sameRef, unitOf, ownRow } from './quantity';
import { CANCEL_TRANSITIONS, canDispatchMove, own } from './reducer';
import { intentsOf, positionId, type OtherFill, type Tx } from './runtime';
import { instantOf, ORDERS_OVER, taipeiDate } from './time';
import { samePrice } from './ticks';

const REFUSED_LIMIT = 3;
const UNKNOWN_LIMIT = 2;
/** 14:30 後等伺服器向券商更新委託清單的時間；逾時仍沒有交代就標為成交不明，之後讀到仍會更正 */
const EXPIRE_WAIT_MS = 5 * 60_000;
/** 候選委託的時間下限：券商時間可能略早於本機 */
const CANDIDATE_SKEW_MS = 5_000;

const NOT_LIVE = ['refused', 'notSent', 'closedNotSent'] as const;
const judgedNotSent = (i: SendIntent): boolean => (NOT_LIVE as readonly string[]).includes(i.dispatch);
const settled = (i: SendIntent): boolean => judgedNotSent(i) || i.dispatch === 'shadow' || (i.dispatch === 'accepted' && i.progress.terminal);

/** 成交與刪除的數量加起來等於委託量，才知道實際成交多少；只收到終結回報、或只是推定失效的都不算 */
export const accounted = (i: SendIntent): boolean => i.progress.filled + i.progress.cancelled >= i.order.quantity;

const ordersOver = (i: SendIntent): number => instantOf(taipeiDate(i.preparedAt), ORDERS_OVER);

/** 最近連續被拒的筆數，含接受後才被拒的；沒有送出與不明的不影響 */
function refusedRun(tx: Tx): number {
    let run = 0;
    for (const i of Object.values(tx.engine.intents).reverse()) {
        if (i.preparedAt < tx.rt.refusedFrom) break;
        if (i.dispatch === 'refused' || i.progress.terminalKind === 'refusedLater') run += 1;
        else if (i.dispatch === 'accepted') break;
    }
    return run;
}

function stopEntries(tx: Tx): void {
    if (!tx.engine.entryStopped.on && (refusedRun(tx) >= REFUSED_LIMIT || tx.rt.unknownRun >= UNKNOWN_LIMIT)) {
        tx.emit({ t: 'entryStopped', on: true, reason: 'entryStopped' });
    }
}
const countAccepted = (tx: Tx): void => tx.patch({ unknownRun: 0 });

const canCancelMove = (from: CancelIntent['status'], to: CancelIntent['status']): boolean => CANCEL_TRANSITIONS[from].includes(to);
const moveCancel = (tx: Tx, c: CancelIntent, status: CancelIntent['status']): void => tx.emit({ t: 'cancel', cancel: { ...c, status, at: tx.now } });

/** intent 改變後：更新保留帳、刪單狀態，全部終結時結案。vouched：成交量剛由券商更新的清單證明 */
export function sync(tx: Tx, key: string, stoppedByUser = false, vouched = false): void {
    const intent = own(tx.engine.intents, key);
    if (!intent) return;
    const prev = own(tx.engine.reservations, key);
    const next = reservationOf(intent, prev, tx.now);
    if (next && !sameJson(prev, next)) tx.emit({ t: 'reservation', entry: next });
    // 收盤後推定的失效不能證明刪單成功
    if (intent.progress.terminal && intent.progress.terminalKind !== 'expired') {
        for (const c of Object.values(tx.engine.cancels)) {
            if (c.intentKey !== key) continue;
            if (c.status === 'prepared') moveCancel(tx, c, 'notSent');
            else if (canCancelMove(c.status, 'confirmed')) moveCancel(tx, c, 'confirmed');
        }
    }
    settle(tx, intent.planId, stoppedByUser, vouched ? key : null);
}

export function settle(tx: Tx, planId: string, stoppedByUser = false, vouched: string | null = null): void {
    const plan = tx.plan(planId);
    if (!plan) return;
    const all = intentsOf(tx.engine, planId);
    const attempt = all.at(-1)?.attempt;
    const last = all.filter(i => i.attempt === attempt);
    // 推定失效而沒有清單證明：可能已成交、只是回報漏失
    const unsure = (i: SendIntent): boolean => i.dispatch === 'accepted' && i.key !== vouched && i.progress.terminalKind === 'expired' && !accounted(i);
    // 已提醒沒有全部成交，之後剩下的成交回報才到
    if (plan.status === 'needsConfirm' && plan.reason === 'exitUnfilled' && all.every(i => i.dispatch !== 'accepted' || i.progress.filled >= i.order.quantity)) {
        tx.move(planId, 'firing', null);
        tx.move(planId, 'done', null, 'filled');
    }
    // 成交不明的，之後查到了就依結果重新處理
    if (plan.status === 'needsConfirm' && plan.reason === 'unknownOutcome' && !last.some(unsure)) tx.move(planId, 'firing', null);
    if (tx.plan(planId)!.status !== 'firing') return;
    if (!all.every(settled)) return;
    const exit = plan.action.intent === 'exit';
    if (last.length === 0) {
        // 只寫了 firing、還沒寫 intent 就中斷：可確定沒有送出
        if (exit) tx.move(planId, 'needsConfirm', 'exitNotSent');
        else tx.move(planId, 'done', null, 'notSent');
        return;
    }
    if (last.every(i => i.dispatch === 'shadow')) return void tx.move(planId, 'done', 'sendOff', 'shadow');

    const filled = all.reduce((s, i) => s + i.progress.filled, 0);
    if (last.every(i => i.dispatch === 'accepted' && i.progress.filled >= i.order.quantity)) return void tx.move(planId, 'done', null, 'filled');
    if (typeof plan.action.quantity === 'number' && filled >= plan.action.quantity) return void tx.move(planId, 'done', null, 'filled');

    const refused = last.some(i => i.dispatch === 'refused' || (i.dispatch === 'accepted' && i.progress.terminalKind === 'refusedLater'));
    const notSent = last.some(i => i.dispatch === 'notSent');
    if (exit && !stoppedByUser && (refused || notSent)) return void tx.move(planId, 'needsConfirm', refused ? 'exitRefused' : 'exitNotSent');
    const closed = last.some(i => i.dispatch === 'closedNotSent');
    // 只有從條件單頁刪單才是使用者決定不要保護；在別處刪掉或收盤失效都要提醒
    const byUser = (i: SendIntent): boolean => i.progress.terminalKind === 'cancelled'
        && Object.values(tx.engine.cancels).some(c => c.intentKey === i.key && c.status === 'confirmed');
    if (exit && last.some(unsure)) return void tx.move(planId, 'needsConfirm', 'unknownOutcome');
    if (last.some(unsure)) tx.emit({ t: 'alert', planId, reason: 'unknownOutcome' });
    if (exit && !stoppedByUser && !closed && !last.every(i => i.progress.filled >= i.order.quantity || byUser(i))) {
        return void tx.move(planId, 'needsConfirm', 'exitUnfilled');
    }
    if (filled > 0) return void tx.move(planId, 'done', null, 'partial');
    if (closed) return void tx.move(planId, 'done', null, 'closedUnknown');
    tx.move(planId, 'done', stoppedByUser ? 'userPaused' : null, refused ? 'refused' : notSent ? 'notSent' : 'none');
}

/** 送出前就停下：確定沒有送出 */
export function markNotSent(tx: Tx, key: string, code: string, message: string, stoppedByUser = false): void {
    tx.emit({ t: 'dispatchResult', intentKey: key, outcome: { status: 'notSent', code, message, ref: null } });
    sync(tx, key, stoppedByUser);
}

function mergeRef(cur: OrderRef | null, next: OrderRef, instanceId: string | null): OrderRef {
    const incoming: OrderRef = { ...next, instanceId: next.tradeId ? next.instanceId ?? instanceId : null };
    if (!cur) return incoming;
    // trade_id 只在同一個 instance 有效：換 instance 後改用新的，同一個 instance 內不變
    const replace = incoming.tradeId !== null && (cur.tradeId === null || cur.instanceId !== incoming.instanceId);
    return {
        broker: cur.broker,
        tradeId: replace ? incoming.tradeId : cur.tradeId,
        instanceId: replace ? incoming.instanceId : cur.instanceId,
        seqno: cur.seqno ?? incoming.seqno,
        ordno: cur.ordno ?? incoming.ordno,
        orderDate: cur.orderDate,
    };
}

/** 確認這一筆委託存在（回應、標記或使用者指定） */
function matchOrder(tx: Tx, key: string, ref: OrderRef, by: 'response' | 'tag' | 'user', instanceId: string | null): boolean {
    const intent = own(tx.engine.intents, key)!;
    const late = judgedNotSent(intent);
    if (intent.dispatch !== 'accepted' && !canDispatchMove(intent.dispatch, 'accepted')) return false;
    const merged = mergeRef(intent.ref, ref, instanceId);
    if (intent.dispatch !== 'accepted' || !sameJson(intent.ref, merged)) tx.emit({ t: 'orderMatched', intentKey: key, ref: merged, by });
    if (intent.dispatch !== 'accepted') countAccepted(tx);
    if (late) afterLateOrder(tx, intent);
    drainOrphans(tx, key);
    return true;
}

/** 先前判定沒有送出的委託其實存在：不可再讓使用者重送一次 */
function afterLateOrder(tx: Tx, intent: SendIntent): void {
    tx.emit({ t: 'alert', planId: intent.planId, reason: 'lateOrderFound' });
    if (tx.plan(intent.planId)?.status === 'needsConfirm') tx.move(intent.planId, 'firing', 'lateOrderFound');
}

function addProgress(tx: Tx, key: string, patch: Partial<OrderProgress>): void {
    const intent = own(tx.engine.intents, key)!;
    const next = mergeProgress(intent.progress, patch, intent.order.quantity);
    if (sameJson(next, intent.progress)) return;
    tx.emit({ t: 'orderProgress', intentKey: key, progress: next });
    if (next.reserved && !intent.progress.reserved) tx.note(intent.planId, 'reservedOrder');
    if (next.terminalKind === 'refusedLater') stopEntries(tx);
}

export function applyOutcome(tx: Tx, key: string, outcome: DispatchOutcome): void {
    const intent = own(tx.engine.intents, key);
    if (!intent) return;
    const instanceChanged = outcome.status === 'accepted' && outcome.instanceId !== intent.instanceId;
    if (outcome.status === 'accepted') {
        // prepared 還沒送出，不可能有接受的回應；已由回報得知被拒的，以較晚的回報為準
        if (intent.dispatch === 'prepared' || intent.dispatch === 'refused') return;
        if (intent.dispatch === 'accepted') matchOrder(tx, key, outcome.ref, 'response', outcome.instanceId);
        else if (canDispatchMove(intent.dispatch, 'accepted')) {
            const late = judgedNotSent(intent);
            tx.emit({ t: 'dispatchResult', intentKey: key, outcome: { ...outcome, ref: mergeRef(intent.ref, outcome.ref, outcome.instanceId) } });
            countAccepted(tx);
            if (outcome.reserved) tx.note(intent.planId, 'reservedOrder');
            if (late) afterLateOrder(tx, intent);
            drainOrphans(tx, key);
        }
        if (outcome.reserved && intent.dispatch === 'accepted') addProgress(tx, key, { reserved: true });
        sync(tx, key);
        if (instanceChanged) pauseEverything(tx, 'instanceChanged');
        return;
    }
    if (!canDispatchMove(intent.dispatch, outcome.status)) {
        // 早到的回報已證明委託存在；回應卻說沒有成立時不採信任何一邊，改以委託清單為準
        if (intent.dispatch === 'accepted') tx.effect({ type: 'reconcile', intentKeys: [key] });
        return;
    }
    tx.emit({ t: 'dispatchResult', intentKey: key, outcome });
    if (outcome.status === 'unknown') {
        tx.patch({ unknownRun: tx.rt.unknownRun + 1 });
        tx.note(intent.planId, 'unknownOutcome');
        tx.effect({ type: 'reconcile', intentKeys: [key] });
        drainOrphans(tx, key);
    }
    stopEntries(tx);
    sync(tx, key);
}

// ───────────────────────── 回報 ─────────────────────────

function reportPatch(intent: SendIntent, r: OrderReport): Partial<OrderProgress> | null {
    if (r.kind === 'cancel') return { terminal: true, terminalKind: 'cancelled' };
    if (r.kind === 'refused') return { terminal: true, terminalKind: 'refusedLater' };
    if (r.kind !== 'deal' || !r.fill) return {};
    const ordno = r.ref.ordno ?? intent.ref?.ordno ?? null;
    if (!ordno) return null;
    const { exchangeSeq, quantity, price, at } = r.fill;
    return { fills: { [fillKey(r.accountKey, r.ref.orderDate, ordno, exchangeSeq)]: { quantity, price, at } } };
}

const reportFits = (i: SendIntent, r: OrderReport): boolean => {
    if (i.position.accountKey !== r.accountKey || i.dispatch === 'prepared' || i.dispatch === 'shadow') return false;
    if (i.tag !== null && r.tag !== null) return i.tag === r.tag;
    // 沒有標記時，只有已對上的委託才可用編號比對
    return i.dispatch === 'accepted' && !!i.ref && sameRef(i.ref, { ...r.ref, instanceId: r.ref.instanceId ?? r.instanceId });
};

/** 券商說這筆被拒：從來沒有成立過，不可記成接受，也不是「後來出現」 */
function refusedByBroker(tx: Tx, i: SendIntent, ref: OrderRef, instanceId: string): void {
    if (!judgedNotSent(i)) applyOutcome(tx, i.key, { status: 'refused', code: 'REPORTED', message: '', ref: mergeRef(i.ref, ref, instanceId) });
}

export function applyReport(tx: Tx, r: OrderReport): void {
    const hits = Object.values(tx.engine.intents).filter(i => reportFits(i, r) && tagStillWatched(tx, i));
    if (hits.length !== 1) {
        // 還有委託等著取得編號時才暫存；其他來源的回報與引擎無關
        const waiting = Object.values(tx.engine.intents).some(i => i.position.accountKey === r.accountKey
            && (i.dispatch === 'dispatchStarted' || i.dispatch === 'unknown' || (i.dispatch === 'accepted' && !i.ref?.ordno)));
        if (!waiting) tx.patch({ orphans: [] });
        else if (r.kind !== 'order') tx.patch({ orphans: [...tx.rt.orphans.slice(-999), r] });
        return;
    }
    const key = hits[0]!.key;
    // 舊 instance 的回報仍可信，但它的 trade_id 已失效
    const stale = tx.rt.instanceId !== null && r.instanceId !== tx.rt.instanceId;
    const ref = stale ? { ...r.ref, tradeId: null } : r.ref;
    if (r.kind === 'refused' && hits[0]!.dispatch !== 'accepted') return refusedByBroker(tx, hits[0]!, ref, r.instanceId);
    if (!matchOrder(tx, key, ref, 'tag', r.instanceId)) return;
    const patch = reportPatch(own(tx.engine.intents, key)!, r);
    if (patch === null) tx.patch({ orphans: [...tx.rt.orphans, { ...r, tag: r.tag ?? hits[0]!.tag }] });
    else addProgress(tx, key, patch);
    sync(tx, key);
}

/** 對上委託或取得 ordno 後，補進先前暫存的回報 */
function drainOrphans(tx: Tx, key: string): void {
    const intent = own(tx.engine.intents, key)!;
    const rest: OrderReport[] = [];
    for (const r of tx.rt.orphans) {
        const patch = reportFits(intent, r) ? reportPatch(intent, r) : null;
        if (patch === null) rest.push(r);
        else addProgress(tx, key, patch);
    }
    if (rest.length !== tx.rt.orphans.length) tx.patch({ orphans: rest });
}

/** 使用者結案為沒有送出後，標記只監看到當日收盤 */
const tagStillWatched = (tx: Tx, i: SendIntent): boolean => i.dispatch !== 'closedNotSent' || tx.now <= (i.watchTagUntil ?? 0);

// ───────────────────────── 委託清單 ─────────────────────────

const sameInstrument = (i: SendIntent, r: OrderRow): boolean =>
    r.accountKey === i.position.accountKey && r.code === i.order.contract.code && r.side === i.order.side && r.lot === i.order.lot;

/** 只有標記唯一相符才自動接上；已對上的委託另可用 seqno／ordno 接回 */
function findRow(i: SendIntent, rows: readonly OrderRow[]): OrderRow | null {
    if (i.tag !== null) {
        const tagged = rows.filter(r => r.tag === i.tag);
        if (tagged.length > 1) return null;
        if (tagged[0]) return sameInstrument(i, tagged[0]) ? tagged[0] : null;
    }
    if (i.dispatch !== 'accepted' || !i.ref) return null;
    const hits = rows.filter(r => r.tag === null && sameInstrument(i, r) && sameRef(i.ref!, r.ref));
    return hits.length === 1 ? hits[0]! : null;
}

function rowPatch(r: OrderRow, now: number): Partial<OrderProgress> {
    if (!r.terminal) return { filled: r.filled, cancelled: r.cancelled };
    const kind = r.filled >= r.quantity ? 'filled'
        : r.cancelled > 0 || r.filled > 0 ? 'cancelled'
        : now >= instantOf(r.ref.orderDate, 13 * 60 + 30) ? 'expired' : 'refusedLater';
    return { filled: r.filled, cancelled: r.cancelled, terminal: true, terminalKind: kind };
}

const reconcilable = (tx: Tx, i: SendIntent): boolean =>
    i.dispatch !== 'prepared' && i.dispatch !== 'shadow' && tagStillWatched(tx, i) && !(i.dispatch === 'accepted' && i.progress.terminal && accounted(i));

export function applyOrderList(tx: Tx, instanceId: string, input: OrderRow[], refreshed = false): void {
    // 另一個 instance 的清單：編號不可用，也不代表目前狀態
    if (tx.rt.instanceId !== null && tx.rt.instanceId !== instanceId) return;
    const rows = input.map(r => (r.ref.instanceId === null ? { ...r, ref: { ...r.ref, instanceId } } : r));
    trackOtherFills(tx, rows);
    tx.patch({ orders: { rows, at: tx.now } });
    for (const { key } of Object.values(tx.engine.intents)) {
        const i = own(tx.engine.intents, key)!;
        if (!reconcilable(tx, i)) continue;
        const row = findRow(i, rows);
        if (!row) continue;
        const patch = rowPatch(row, tx.now);
        // 已終結、沒有任何成交與刪單的列：被拒的委託仍會留在清單裡
        const dead = row.terminal && row.filled <= 0 && row.cancelled <= 0;
        if (dead && i.dispatch !== 'accepted' && (judgedNotSent(i) || patch.terminalKind === 'refusedLater')) {
            refusedByBroker(tx, i, row.ref, instanceId);
            continue;
        }
        if (!matchOrder(tx, key, row.ref, 'tag', instanceId)) continue;
        // 剛向券商更新過：已終結的、或收盤後仍列為有效的，成交量不會再變，其餘都沒有成交
        const over = refreshed && tx.now >= ordersOver(i);
        const vouched = refreshed && (row.terminal || over);
        if (vouched && patch.terminalKind === 'cancelled') patch.cancelled = Math.max(row.cancelled, row.quantity - row.filled);
        addProgress(tx, key, over && !row.terminal && !i.progress.reserved ? { ...patch, terminal: true, terminalKind: 'expired' } : patch);
        sync(tx, key, false, vouched);
    }
}

/** 其他來源（手動、瀏覽器）的成交：清單已看到、庫存快照可能還沒反映 */
function trackOtherFills(tx: Tx, rows: OrderRow[]): void {
    const first = tx.rt.orders === null;
    const seen: Record<string, number> = { ...tx.rt.otherSeen };
    const added: OtherFill[] = [];
    for (const r of rows) {
        if (ownRow(tx.engine, r) || (r.tag !== null && Object.values(tx.engine.intents).some(i => i.tag === r.tag && sameInstrument(i, r)))) continue;
        const id = `${r.accountKey}|${r.code}|${r.side}|${r.ref.orderDate}|${r.ref.ordno ?? r.ref.seqno ?? r.ref.tradeId ?? ''}`;
        const before = own(seen, id) ?? (first ? r.filled : 0);
        const base = { accountKey: r.accountKey, code: r.code, side: r.side, arrivedAt: tx.now };
        if (r.filled > before) added.push({ ...base, quantity: (r.filled - before) * unitOf(r.lot), unsure: false });
        else if (first && r.filled > 0) added.push({ ...base, quantity: 0, unsure: true });
        seen[id] = Math.max(before, r.filled);
    }
    const today = taipeiDate(tx.now);
    tx.patch({ otherSeen: seen, otherFills: [...tx.rt.otherFills.filter(f => taipeiDate(f.arrivedAt) === today), ...added] });
}

export function applyPositions(tx: Tx, snapshots: PositionSnapshot[]): void {
    const positions = { ...tx.rt.positions };
    for (const s of snapshots) {
        const id = positionId(s.position);
        const cur = own(positions, id);
        if (!cur || s.queryStartedAt >= cur.queryStartedAt) positions[id] = s;
    }
    tx.patch({ positions });
    for (const r of Object.values(tx.engine.reservations)) {
        if (canRelease(r, own(tx.engine.intents, r.intentKey), own(positions, positionId(r.position)))) {
            tx.emit({ t: 'reservation', entry: { ...r, released: true } });
        }
    }
}

/** 內容相同、沒有標記、送出前不存在的委託：只列給使用者指定 */
export function reconcile(i: SendIntent, rows: readonly OrderRow[], taken: (r: OrderRow) => boolean): ReconcileResult {
    const row = findRow(i, rows);
    if (row) return { kind: 'matched', row };
    const candidates = rows.filter(r => r.tag === null && sameInstrument(i, r) && r.quantity === i.order.quantity
        && (i.order.priceType === 'MKT' || samePrice(r.price, i.order.price))
        && r.ref.orderDate === taipeiDate(i.preparedAt)
        && (r.placedAt === null || r.placedAt >= i.preparedAt - CANDIDATE_SKEW_MS)
        && !rowIds(r).some(id => i.knownOrders.includes(id)) && !taken(r));
    return candidates.length ? { kind: 'candidates', rows: candidates } : { kind: 'none' };
}

export function candidatesFor(tx: Pick<Tx, 'engine' | 'rt'>, i: SendIntent): OrderRow[] {
    if (i.dispatch !== 'unknown') return [];
    const res = reconcile(i, tx.rt.orders?.rows ?? [], r => ownRow(tx.engine, r));
    return res.kind === 'matched' ? [res.row] : res.kind === 'candidates' ? res.rows : [];
}

export function applyDecision(tx: Tx, key: string, decision: ResolveDecision): void {
    const intent = own(tx.engine.intents, key);
    if (intent?.dispatch !== 'unknown') return;
    if (decision.result === 'notSent') {
        tx.emit({ t: 'resolved', intentKey: key, decision });
        return sync(tx, key);
    }
    const row = candidatesFor(tx, intent).find(r => r.ref.tradeId === decision.tradeId);
    if (!row) return;
    tx.emit({ t: 'resolved', intentKey: key, decision });
    matchOrder(tx, key, row.ref, 'user', tx.rt.instanceId);
    addProgress(tx, key, rowPatch(row, tx.now));
    sync(tx, key);
}

/** 當天 14:30 後整股委託不可能還在場上；沒有收到終結回報的也要結案。先等伺服器向券商更新清單 */
export function expireOrders(tx: Tx): void {
    for (const { key } of Object.values(tx.engine.intents)) {
        const i = own(tx.engine.intents, key)!;
        if (i.dispatch !== 'accepted' || i.progress.terminal || i.progress.reserved) continue;
        if (tx.now < ordersOver(i) + EXPIRE_WAIT_MS) continue;
        addProgress(tx, key, { terminal: true, terminalKind: 'expired' });
        sync(tx, key);
    }
}

// ───────────────────────── 刪單 ─────────────────────────

/** 只能刪引擎送出、已對上、目前 instance 內有編號、還沒終結的委託 */
function cancellable(tx: Tx, i: SendIntent | undefined): boolean {
    const g = tx.rt.gates;
    return !!i && i.dispatch === 'accepted' && !i.progress.terminal && !!i.ref?.tradeId
        && !!g && !g.safeMode && g.env === i.position.env && g.instanceId !== null && i.ref.instanceId === g.instanceId;
}

export function requestCancel(tx: Tx, intentKey: string): void {
    if (!cancellable(tx, own(tx.engine.intents, intentKey))) return;
    const prior = Object.values(tx.engine.cancels).filter(c => c.intentKey === intentKey);
    // 結果不明的可以由使用者再刪一次：重複刪單不會多成交
    if (prior.some(c => ['prepared', 'dispatchStarted', 'accepted'].includes(c.status))) return;
    const key = `${intentKey}#c${prior.length + 1}`;
    tx.emit({ t: 'cancel', cancel: { key, intentKey, cause: 'user', status: 'prepared', at: tx.now } });
    tx.effect({ type: 'cancelOrder', cancelKey: key });
}

export function applyCancelProgress(tx: Tx, cancelKey: string, status: 'dispatchStarted' | 'accepted' | 'refused' | 'notSent' | 'unknown'): void {
    const c = own(tx.engine.cancels, cancelKey);
    if (!c || !canCancelMove(c.status, status)) return;
    if (status === 'dispatchStarted' && !cancellable(tx, own(tx.engine.intents, c.intentKey))) return moveCancel(tx, c, 'notSent');
    moveCancel(tx, c, status);
    if (status === 'accepted' || status === 'unknown') tx.effect({ type: 'reconcile', intentKeys: [c.intentKey] });
}

// ───────────────────────── 全部暫停 ─────────────────────────

/** 尚未送出的 intent 一併停下；已送出的不受影響 */
export function dropPrepared(tx: Tx, planId: string, code: ReasonCode, stoppedByUser: boolean): boolean {
    const waiting = intentsOf(tx.engine, planId).filter(i => i.dispatch === 'prepared');
    for (const i of waiting) markNotSent(tx, i.key, code, '送出前已停止', stoppedByUser);
    return waiting.length > 0;
}

export function pauseEverything(tx: Tx, reason: ReasonCode): void {
    if (!tx.engine.pausedAll.on) tx.emit({ t: 'pauseAll', on: true, reason });
    const planReason = reason === 'userPaused' ? 'pausedAll' : reason;
    for (const p of tx.livePlans()) {
        if (p.status === 'firing') dropPrepared(tx, p.id, planReason, false);
        else {
            if (p.status === 'needsConfirm') tx.setMem(p.id, { pending: null });
            else if (p.status !== 'paused') tx.move(p.id, 'paused', planReason);
        }
    }
}
