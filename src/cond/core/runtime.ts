// src/cond/core/runtime.ts — fork：只在記憶體的狀態，以及一次呼叫中的變更累積（Tx）。

import type { CoreResult, CoreState } from './contract';
import type {
    BookLevel, CoreEffect, EngineState, FeedGap, GapKind, Gates, JournalBody, OrderReport, OrderRow, Plan, PlanStatus,
    PositionKey, PositionSnapshot, ReasonCode, SendIntent, SessionInfo, DoneResult,
} from './model';
import { canPlanMove, isOver, own, reduce } from './reducer';
import { inWatchHours, watchMs } from './time';

export interface TradeQuote {
    seq: number; day: string; at: number; arrived: number;
    close: number; volume: number; totalVolume: number; high: number; low: number;
}
/** 已去掉價格 0 的市價檔，由最佳價往外排 */
export interface BookQuote { seq: number; day: string; at: number; arrived: number; bids: BookLevel[]; asks: BookLevel[] }

export interface Quote {
    trade: TradeQuote | null;
    book: BookQuote | null;
    tradeTrial: boolean;
    bookTrial: boolean;
    /** 五檔兩側全空的起點 */
    emptySince: number | null;
    /** 最近一次核對到訂閱存在 */
    verifiedAt: number | null;
    /** 最近一次快照的最佳買賣與手上五檔一致 */
    bookVerifiedAt: number | null;
    /** 最近一次以快照證明五檔沒有過時 */
    confirmedAt: number | null;
    /** 最近一筆真實成交的時間；換日不清除 */
    lastTradeAt: number | null;
}
export const emptyQuote = (): Quote => ({
    trade: null, book: null, tradeTrial: false, bookTrial: false, emptySince: null, verifiedAt: null, bookVerifiedAt: null, confirmedAt: null, lastTradeAt: null,
});

export interface LeafMem {
    hold: { since: number; ask: ReasonCode | null } | null;
    /** bookDrop：由大到小的單調佇列；until 是這個量最後仍有效的時間 */
    peaks: { volume: number; until: number }[];
    bookSeq: number;
    /** 突破／跌破是否看過另一側；maybe：從快照還原，不確定 */
    seen: 'no' | 'yes' | 'maybe';
    /** dayExtreme 的基準 */
    base: number | null;
    tradeSeq: number;
    latch: { until: number; ask: ReasonCode | null } | null;
}
export const emptyLeafMem = (seen: LeafMem['seen'] = 'no'): LeafMem => ({
    hold: null, peaks: [], bookSeq: 0, seen, base: null, tradeSeq: 0, latch: null,
});

/** 尚未以恢復後的行情判斷過的缺口（聯集） */
export interface PlanGap { kinds: GapKind[]; from: number; to: number }

/** 已要求伺服器讀資料、等待 prepare() */
export interface Pending {
    attempt: number;
    at: number;
    confirmed: boolean;
    triggerPrice: number | null;
    /** 缺口後自動出場：庫存必須在這之後才開始查詢 */
    freshAfter: number | null;
}

export interface PlanMem {
    leaves: Record<string, LeafMem>;
    gap: PlanGap | null;
    pending: Pending | null;
    /** 目前的 intent 由使用者確認送出，不再套用自動送單的價格護欄 */
    userSent: boolean;
}

export interface OpenGap { code: string | null; kind: GapKind; from: number; openedAt: number; closedCodes: string[] }

/** unsure：引擎第一次讀到清單時就已存在的成交，不知道庫存快照是否已反映；數量為 0，只用來要求較新的快照 */
export interface OtherFill { accountKey: string; code: string; side: string; quantity: number; arrivedAt: number; unsure: boolean }

export interface Runtime {
    gates: Gates | null;
    instanceId: string | null;
    quotes: Record<string, Quote>;
    sessions: Record<string, SessionInfo>;
    /** 開盤後仍沒有合約資料的商品，從何時開始 */
    sessionMissing: Record<string, number>;
    mem: Record<string, PlanMem>;
    gaps: OpenGap[];
    positions: Record<string, PositionSnapshot>;
    orders: { rows: OrderRow[]; at: number } | null;
    /** 其他來源委託已看過的成交量，用來找出庫存快照可能還沒反映的成交 */
    otherSeen: Record<string, number>;
    otherFills: OtherFill[];
    /** ordno 還不知道的成交，等對上委託再計入 */
    orphans: OrderReport[];
    /** 連續被拒從這個時間之後的委託開始算 */
    refusedFrom: number;
    unknownRun: number;
    watchedKey: string;
    /** 最近一次清除舊條件的日期 */
    prunedOn: string | null;
}
export const emptyRuntime = (): Runtime => ({
    gates: null, instanceId: null, quotes: {}, sessions: {}, sessionMissing: {}, mem: {}, gaps: [], positions: {}, orders: null,
    otherSeen: {}, otherFills: [], orphans: [], refusedFrom: 0, unknownRun: 0, watchedKey: '', prunedOn: null,
});

export type State = CoreState<Runtime>;

export const positionId = (p: PositionKey): string => [p.env, p.accountKey, p.code, p.cond, p.exitSide].join('|');
export const planPosition = (p: Plan): PositionKey => ({
    env: p.env, accountKey: p.account.key, code: p.contract.code, cond: p.action.cond,
    exitSide: p.action.intent === 'exit' ? p.action.side : p.action.side === 'Buy' ? 'Sell' : 'Buy',
});

export const isLive = (p: Plan): boolean => !isOver(p) && p.status !== 'draft';
export const intentsOf = (e: EngineState, planId: string): SendIntent[] =>
    Object.values(e.intents).filter(i => i.planId === planId).sort((a, b) => a.attempt - b.attempt || a.legNo - b.legNo);
export const planCodes = (p: Plan): string[] => [...new Set([p.contract.code, ...p.rule.all.map(l => l.contract.code)])];

export function gapOpenFor(rt: Runtime, code: string): OpenGap | undefined {
    return rt.gaps.find(g => (g.code === null || g.code === code) && !g.closedCodes.includes(code));
}

/** 一次核心呼叫：引擎狀態只經由 emit 改變，輸入的 state 不會被改動 */
export class Tx {
    engine: EngineState;
    rt: Runtime;
    private readonly events: JournalBody[] = [];
    private readonly tail: CoreEffect[] = [];

    constructor(state: State, readonly now: number) {
        this.engine = state.engine;
        this.rt = state.runtime;
    }

    emit(body: JournalBody): void {
        this.engine = reduce(this.engine, body, this.now);
        this.events.push(body);
    }

    effect(e: CoreEffect): void { this.tail.push(e); }

    plan(id: string): Plan | undefined { return own(this.engine.plans, id); }
    livePlans(): Plan[] { return Object.values(this.engine.plans).filter(isLive); }
    note(planId: string | null, reason: ReasonCode): void { this.emit({ t: 'note', planId, reason }); }

    mem(planId: string): PlanMem { return own(this.rt.mem, planId) ?? { leaves: {}, gap: null, pending: null, userSent: false }; }
    setMem(planId: string, patch: Partial<PlanMem>): void {
        this.rt = { ...this.rt, mem: { ...this.rt.mem, [planId]: { ...this.mem(planId), ...patch } } };
    }
    patch(p: Partial<Runtime>): void { this.rt = { ...this.rt, ...p }; }

    quote(code: string): Quote { return own(this.rt.quotes, code) ?? emptyQuote(); }
    setQuote(code: string, patch: Partial<Quote>): void {
        this.patch({ quotes: { ...this.rt.quotes, [code]: { ...this.quote(code), ...patch } } });
    }

    /** 清掉持續秒數、窗口、基準與維持中的瞬間條件；「看過另一側」保留 */
    resetVolatile(planId: string): void {
        const { leaves } = this.mem(planId);
        this.setMem(planId, { leaves: Object.fromEntries(Object.entries(leaves).map(([id, m]) => [id, emptyLeafMem(m.seen)])) });
    }

    addGap(planId: string, gap: FeedGap): void {
        const cur = this.mem(planId).gap;
        const to = gap.to ?? this.now;
        this.resetVolatile(planId);
        // 全在盤外的缺口沒有錯過任何成交；仍跨到盤中的，結束時會以完整的起訖再記一次
        if (gap.kind !== 'resume' && !inWatchHours(to) && watchMs(gap.from, to) === 0) return;
        this.setGap(planId, cur
            ? { kinds: [...new Set([...cur.kinds, gap.kind])], from: Math.min(cur.from, gap.from), to: Math.max(cur.to, to) }
            : { kinds: [gap.kind], from: gap.from, to });
    }

    /** 恢復監看造成的缺口要落盤：盤外重啟不會另外記缺口，否則隔天開盤就忘了要先問 */
    setGap(planId: string, gap: PlanGap | null): void {
        this.setMem(planId, { gap });
        const saved = this.plan(planId)?.unjudgedGap ?? null;
        const next = gap?.kinds.includes('resume') ? gap : null;
        if (JSON.stringify(saved) !== JSON.stringify(next)) this.emit({ t: 'unjudgedGap', planId, gap: next });
    }

    /** 不合法的轉移回 false，不產生事件 */
    move(planId: string, to: PlanStatus, reason: ReasonCode | null, result: DoneResult | null = null): boolean {
        const plan = this.plan(planId);
        if (!plan || !canPlanMove(plan.status, to)) return false;
        this.emit({ t: 'planStatus', planId, rev: plan.rev + 1, from: plan.status, to, reason, result });
        this.setMem(planId, { pending: null });
        if (plan.status === 'armed') this.resetVolatile(planId);
        if (!isLive(this.plan(planId)!)) {
            const mem = { ...this.rt.mem };
            delete mem[planId];
            this.patch({ mem });
        }
        return true;
    }

    finish(): CoreResult<Runtime> {
        const effects: CoreEffect[] = [...(this.events.length ? [{ type: 'journal' as const, events: this.events }] : []), ...this.tail];
        return { state: { engine: this.engine, runtime: this.rt }, effects };
    }
}

/** 這幾種缺口不論長短，出場也要先問；與較短的行情缺口重疊時仍然先問（比 §6.3 的優先順序更保守） */
export const gapAlwaysAsks = (kinds: readonly GapKind[]): boolean => kinds.some(k => k === 'instance' || k === 'restart' || k === 'resume');
