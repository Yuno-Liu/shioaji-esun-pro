// src/cond/core/conditions.ts — fork：第一批條件的判斷（純函式）。規則見 docs/fork/conditional-orders.md §5。

import type { Leaf, LeafParams, LeafResult, ReasonCode, SessionInfo, Tri } from './model';
import { FEED_VERIFY_MS } from './model';
import { emptyLeafMem, type BookQuote, type LeafMem, type PlanGap, type Quote } from './runtime';
import { gte, lte, samePrice } from './ticks';
import { inStockSession, inWatchHours, instantOf, parseHhmm, taipeiDate } from './time';

/** 訂閱核對或行情超過這麼久沒有動靜，就不能再把手上的資料當成目前狀態 */
export const EVIDENCE_MS = 3 * FEED_VERIFY_MS;
export const LATE_TIME_MS = 60_000;
export const SUSPEND_MS = 60_000;

export interface LeafEnv {
    now: number;
    quote: Quote;
    session: SessionInfo | null;
    gap: PlanGap | null;
}

export interface LeafEval {
    result: LeafResult;
    /**
     * 缺口檢查用：恢復後的第一筆資料是否已在成立那一側（不管持續秒數）。
     * 瞬間條件恢復後要重新建立基準，所以一律 false。
     */
    level: Tri;
    mem: LeafMem;
    /** 這次第一次看到另一側 */
    sawOther: number | null;
}

type Instant = { value: Tri; ask: ReasonCode | null; observed: number | null; reason: ReasonCode | null };
const yes = (observed: number | null, ask: ReasonCode | null = null): Instant => ({ value: 'true', ask, observed, reason: null });
const no = (observed: number | null, reason: ReasonCode | null = null): Instant => ({ value: 'false', ask: null, observed, reason });
const dunno = (reason: ReasonCode, observed: number | null = null): Instant => ({ value: 'unknown', ask: null, observed, reason });
const when = (ok: boolean, observed: number | null): Instant => (ok ? yes(observed) : no(observed));

/** 某價位的掛單量；empty：可確知沒有掛單（優於最佳一檔，或夾在兩檔之間） */
export function levelAt(book: BookQuote, side: 'bid' | 'ask', price: number): { kind: 'in'; volume: number } | { kind: 'empty' } | { kind: 'unknown'; reason: ReasonCode } {
    const levels = side === 'bid' ? book.bids : book.asks;
    if (levels.length === 0) return { kind: 'unknown', reason: 'oneSideEmpty' };
    const hit = levels.find(l => samePrice(l.price, price));
    if (hit) return { kind: 'in', volume: hit.volume };
    const worst = levels[levels.length - 1]!.price;
    const beyond = side === 'bid' ? price < worst : price > worst;
    return beyond ? { kind: 'unknown', reason: 'levelOutOfBook' } : { kind: 'empty' };
}

const total = (levels: { volume: number }[]): number => levels.reduce((s, l) => s + l.volume, 0);

function bookInstant(leaf: Extract<Leaf, { kind: 'bookLevel' | 'bookRatio' }>, book: BookQuote): Instant {
    if (leaf.kind === 'bookRatio') {
        const [b, a] = [total(book.bids), total(book.asks)];
        if (b <= 0 || a <= 0) return dunno('oneSideEmpty');
        const ratio = b / a;
        return when(leaf.params.cmp === 'gte' ? gte(ratio, leaf.params.ratio) : lte(ratio, leaf.params.ratio), ratio);
    }
    const p = leaf.params;
    const at = levelAt(book, p.book, p.price);
    if (at.kind === 'unknown') return dunno(at.reason);
    if (at.kind === 'empty') return p.cmp === 'lte' ? yes(0, 'levelEmpty') : no(0);
    return when(p.cmp === 'gte' ? at.volume >= p.volume : at.volume <= p.volume, at.volume);
}

/** 持續秒數：到期後要有新的五檔或快照證明，五檔沒動不算持續成立（§5.1） */
function held(instant: Instant, holdSec: number, mem: LeafMem, q: Quote, now: number): { out: Instant; mem: LeafMem } {
    if (instant.value !== 'true') return { out: instant, mem: { ...mem, hold: null } };
    if (holdSec <= 0) return { out: instant, mem };
    const prev = mem.hold && mem.hold.since <= now ? mem.hold : { since: now, ask: null };
    const hold = { since: prev.since, ask: prev.ask ?? instant.ask };
    const due = hold.since + holdSec * 1000;
    if (now < due) return { out: no(instant.observed, 'warmingUp'), mem: { ...mem, hold } };
    if ((q.book?.arrived ?? 0) >= due || (q.confirmedAt ?? 0) >= due) return { out: { ...instant, ask: hold.ask }, mem: { ...mem, hold } };
    if (now <= due + FEED_VERIFY_MS) return { out: dunno('staleBook', instant.observed), mem: { ...mem, hold } };
    return { out: dunno('staleBook', instant.observed), mem: { ...mem, hold: null } };
}

const latched = (instant: Instant, leaf: Leaf, mem: LeafMem, now: number): { out: Instant; mem: LeafMem } => {
    if (instant.value === 'true') return { out: instant, mem: { ...mem, latch: { until: now + leaf.latchSec * 1000, ask: instant.ask } } };
    if (mem.latch && now <= mem.latch.until && now >= mem.latch.until - leaf.latchSec * 1000) return { out: yes(instant.observed, mem.latch.ask), mem };
    return { out: instant, mem: { ...mem, latch: null } };
};

function dropInstant(p: LeafParams['bookDrop'], book: BookQuote, mem: LeafMem, now: number): { out: Instant; mem: LeafMem } {
    const at = levelAt(book, p.book, p.price);
    if (at.kind === 'unknown') return { out: dunno(at.reason), mem: { ...mem, peaks: [], latch: null, bookSeq: book.seq } };
    const cur = at.kind === 'in' ? at.volume : 0;
    // 佇列由大到小；較小且較舊的值不可能再成為最大值，直接丟掉
    let peaks = mem.peaks;
    const last = peaks[peaks.length - 1];
    if (last && last.volume === cur) peaks = [...peaks.slice(0, -1), { volume: cur, until: now }];
    else {
        const kept = last ? [...peaks.slice(0, -1), { ...last, until: now }] : [];
        while (kept.length && kept[kept.length - 1]!.volume <= cur) kept.pop();
        peaks = [...kept, { volume: cur, until: now }];
    }
    peaks = peaks.filter(w => w.until >= now - p.windowSec * 1000);
    const max = peaks[0]!.volume;
    const next = { ...mem, peaks, bookSeq: book.seq };
    if (mem.peaks.length === 0 || max < p.minBase) return { out: no(cur, 'warmingUp'), mem: next };
    const drop = ((max - cur) / max) * 100;
    return { out: gte(drop, p.dropPct) ? yes(cur, at.kind === 'empty' ? 'levelEmpty' : null) : no(cur), mem: next };
}

/** 合約標示暫停；沒有標示時，盤中五檔兩側全空且超過 60 秒沒有成交也視為暫停（§5） */
function looksSuspended(env: LeafEnv): boolean {
    const { quote: q, now, session } = env;
    if (session?.suspended) return true;
    return session?.phase === 'continuous' && inStockSession(now)
        && q.emptySince !== null && now - q.emptySince > SUSPEND_MS && now - (q.trade?.arrived ?? 0) > SUSPEND_MS;
}

function timeLeaf(leaf: Extract<Leaf, { kind: 'flatten' | 'atTime' }>, env: LeafEnv, today: string): { out: Instant; level: Tri } {
    const target = leaf.kind === 'atTime' ? leaf.params.at : instantOf(today, parseHhmm(leaf.params.time) ?? 24 * 60);
    // 缺口結束前就已到時間，才算「缺口中成立」
    const level: Tri = env.gap && target <= env.gap.to ? 'true' : 'false';
    if (env.now < target) return { out: no(null), level };
    if (!env.session!.tradedToday && env.quote.trade?.day !== today) return { out: dunno('noTradeToday'), level };
    if (leaf.kind === 'atTime' && env.now > target + LATE_TIME_MS) return { out: yes(null, 'lateTime'), level };
    return { out: yes(null), level };
}

export function evalLeaf(leaf: Leaf, prev: LeafMem | undefined, env: LeafEnv): LeafEval {
    const { quote: q, session, now, gap } = env;
    let mem = prev ?? emptyLeafMem();
    let sawOther: number | null = null;
    const done = (i: Instant, level: Tri, asOf: number | null): LeafEval => ({
        result: { leafId: leaf.id, value: i.value, askFirst: i.value === 'true' ? i.ask : null, observed: i.observed, reason: i.value === 'true' ? null : i.reason, asOf },
        level, mem, sawOther,
    });
    const blind = (reason: ReasonCode, wipe = false): LeafEval => {
        if (wipe) mem = emptyLeafMem(mem.seen);
        return done(dunno(reason), 'unknown', null);
    };

    const today = taipeiDate(now);
    const isTime = leaf.kind === 'flatten' || leaf.kind === 'atTime';
    const isBook = leaf.kind === 'bookLevel' || leaf.kind === 'bookDrop' || leaf.kind === 'bookRatio';
    if (!inWatchHours(now)) return blind('marketClosed', true);
    if (!session || session.tradingDay !== today) return blind('warmingUp', true);
    if (looksSuspended(env)) return blind('suspended', true);

    if (isTime) {
        const t = timeLeaf(leaf, env, today);
        return done(t.out, t.level, now);
    }

    if (isBook ? q.bookTrial : q.tradeTrial) {
        // 試撮不是缺口：當日高低的基準仍然有效，只清持續秒數、窗口與維持中的條件
        mem = { ...emptyLeafMem(mem.seen), base: mem.base, tradeSeq: mem.tradeSeq };
        return blind('trialMatch');
    }
    const data = isBook ? q.book : q.trade;
    if (!data || data.day !== today) return blind('warmingUp');
    const proven = Math.max(data.arrived, isBook ? q.confirmedAt ?? 0 : 0);
    if (gap && proven <= gap.to) return blind('feedDown');
    // 訂閱清單只說「想要訂閱」：五檔久沒變動時，要有快照佐證才算沒有過時
    if (now - Math.max(proven, (isBook ? q.bookVerifiedAt : q.verifiedAt) ?? 0) > EVIDENCE_MS) return blind('feedDown', true);

    switch (leaf.kind) {
        case 'bookLevel':
        case 'bookRatio': {
            const instant = bookInstant(leaf, q.book!);
            const h = held(instant, leaf.params.holdSec, mem, q, now);
            mem = h.mem;
            return done(h.out, instant.value, q.book!.at);
        }
        case 'bookDrop': {
            const d = dropInstant(leaf.params, q.book!, mem, now);
            const l = d.out.value === 'unknown' ? d : latched(d.out, leaf, d.mem, now);
            mem = l.mem;
            return done(l.out, 'false', q.book!.at);
        }
        case 'price': {
            const { close, at } = q.trade!;
            const { mode, price } = leaf.params;
            if (mode === 'touchGte' || mode === 'touchLte') {
                const out = when(mode === 'touchGte' ? gte(close, price) : lte(close, price), close);
                return done(out, out.value, at);
            }
            const crossed = mode === 'crossUp' ? gte(close, price) : lte(close, price);
            if (!crossed) {
                if (mem.seen !== 'yes') {
                    mem = { ...mem, seen: 'yes' };
                    sawOther = close;
                }
                return done(no(close), 'false', at);
            }
            if (mem.seen === 'no') return done(dunno('waitOtherSide', close), 'false', at);
            return done(yes(close, mem.seen === 'maybe' ? 'crossedInGap' : null), 'true', at);
        }
        case 'changePct': {
            const ref = session.reference;
            if (ref === null || ref <= 0) return done(dunno('noReference'), 'unknown', q.trade!.at);
            const pct = ((q.trade!.close - ref) / ref) * 100;
            const out = when(leaf.params.cmp === 'gte' ? gte(pct, leaf.params.pct) : lte(pct, leaf.params.pct), pct);
            return done(out, out.value, q.trade!.at);
        }
        case 'dayVolume': {
            const out = when(q.trade!.totalVolume >= leaf.params.volume, q.trade!.totalVolume);
            return done(out, out.value, q.trade!.at);
        }
        case 'dayExtreme': {
            const t = q.trade!;
            const high = leaf.params.extreme === 'high';
            const edge = high ? t.high : t.low;
            let out = no(t.close);
            if (mem.base === null) {
                mem = { ...mem, base: edge, tradeSeq: t.seq };
                out = no(t.close, 'warmingUp');
            } else if (t.seq !== mem.tradeSeq) {
                const beyond = high ? edge > mem.base + 1e-6 : edge < mem.base - 1e-6;
                if (beyond && samePrice(t.close, edge)) out = yes(t.close);
                mem = { ...mem, base: high ? Math.max(mem.base, edge) : Math.min(mem.base, edge), tradeSeq: t.seq };
            }
            const l = latched(out, leaf, mem, now);
            mem = l.mem;
            return done(l.out, 'false', t.at);
        }
        default:
            // 尚未開放的條件在建立時就被拒絕；萬一出現也永遠不成立
            return blind('warmingUp');
    }
}

/** 任一為假 → 假；沒有假但有不知道 → 不知道；全部為真才成立，任一要先問就整組先問 */
export function combine(results: readonly LeafResult[]): { value: Tri; ask: ReasonCode | null } {
    if (results.length === 0) return { value: 'unknown', ask: null };
    if (results.some(r => r.value === 'false')) return { value: 'false', ask: null };
    if (results.some(r => r.value !== 'true')) return { value: 'unknown', ask: null };
    return { value: 'true', ask: results.find(r => r.askFirst)?.askFirst ?? null };
}
