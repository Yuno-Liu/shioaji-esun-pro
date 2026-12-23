// src/cond/core/index.ts — fork：條件單核心的組裝。介面與呼叫順序見 contract.ts。
//
// 伺服器要遵守的約定（重播必須得到相同狀態）：
// - journal effect 的每個事件各成一筆 JournalRecord，seq 從 engine.seq + 1 連續編號，at 等於該次呼叫的 now。
// - 伺服器自己寫的事件（epoch）也用 applyJournal() 套用，不可直接改 state。
// - recover() 之後要以 gapClosed（contract: null、kind: 'restart'）結束重啟缺口，條件才會開始判斷。
// - 刪單：收到 cancelOrder effect 後送 cancelProgress(dispatchStarted)，落盤後確認 engine.cancels[key].status 是
//   'dispatchStarted' 才呼叫券商；委託若已終結或換了 instance，核心會改記 notSent。
// - positions 要列出每個監看中的部位，沒有庫存時 quantity 給 0；沒有列出視為讀不到。

import type { Core, CoreState } from './contract';
import type { EngineState, JournalRecord, LeafResult, PlanView } from './model';
import { SCHEMA_VERSION } from './model';
import { evalLeaf } from './conditions';
import { buildOffer, finalCheck, prepare, startDispatch } from './dispatch';
import { buildDraft, canonicalPlan } from './draft';
import { recover, step, watchedContracts } from './engine';
import { historyOf } from './history';
import { candidatesFor } from './orders';
import { closableOf } from './quantity';
import { emptyEngine, JournalError, own, reduce } from './reducer';
import { emptyLeafMem, emptyQuote, emptyRuntime, gapOpenFor, intentsOf, isLive, planCodes, planPosition, positionId, type Runtime, type State } from './runtime';

export { JournalError } from './reducer';
export type { Runtime } from './runtime';

const isCross = (mode: string): boolean => mode === 'crossUp' || mode === 'crossDown';

function restore(engine: EngineState): State {
    if (engine.schema !== SCHEMA_VERSION) throw new JournalError(`不支援的狀態版本 ${String(engine.schema)}`);
    const runtime = emptyRuntime();
    // snapshot 不含「看過另一側」，標為不確定：恢復後已在這一側就先問，不可當成沒看過
    for (const p of Object.values(engine.plans).filter(isLive)) {
        const cross = p.rule.all.filter(l => l.kind === 'price' && isCross(l.params.mode));
        runtime.mem[p.id] = { leaves: Object.fromEntries(cross.map(l => [l.id, emptyLeafMem('maybe')])), gap: null, pending: null, userSent: false };
    }
    return { engine, runtime };
}

function applyJournal(state: State, r: JournalRecord): State {
    if (r.v !== SCHEMA_VERSION) throw new JournalError(`不支援的紀錄版本 ${String(r.v)}`);
    if (r.seq !== state.engine.seq + 1) throw new JournalError(`序號不連續：預期 ${state.engine.seq + 1}，讀到 ${r.seq}`);
    const engine = reduce(state.engine, r.body, r.at);
    if (r.body.t !== 'extreme') return { engine, runtime: state.runtime };
    const { planId, leafId } = r.body;
    const mem = own(state.runtime.mem, planId) ?? { leaves: {}, gap: null, pending: null, userSent: false };
    const leaves = { ...mem.leaves, [leafId]: { ...(own(mem.leaves, leafId) ?? emptyLeafMem()), seen: 'yes' as const } };
    return { engine, runtime: { ...state.runtime, mem: { ...state.runtime.mem, [planId]: { ...mem, leaves } } } };
}

function leaves(state: State, planId: string, now: number): LeafResult[] {
    const plan = own(state.engine.plans, planId);
    if (!plan) return [];
    const mem = own(state.runtime.mem, planId);
    const down = planCodes(plan).some(c => gapOpenFor(state.runtime, c));
    return plan.rule.all.map(leaf => {
        const { result } = evalLeaf(leaf, own(mem?.leaves ?? {}, leaf.id), {
            now, gap: mem?.gap ?? null,
            quote: own(state.runtime.quotes, leaf.contract.code) ?? emptyQuote(),
            session: own(state.runtime.sessions, leaf.contract.code) ?? null,
        });
        return down ? { ...result, value: 'unknown', askFirst: null, reason: 'feedDown' } : result;
    });
}

function view(state: State, planId: string, now: number): PlanView | null {
    const plan = own(state.engine.plans, planId);
    if (!plan) return null;
    const intents = intentsOf(state.engine, planId);
    const cancels = Object.values(state.engine.cancels).filter(c => intents.some(i => i.key === c.intentKey)).sort((a, b) => a.at - b.at);
    return { plan, leaves: isLive(plan) ? leaves(state, planId, now) : [], intents, cancels };
}

export const core: Core<Runtime> = {
    initial: (): CoreState<Runtime> => ({ engine: emptyEngine(), runtime: emptyRuntime() }),
    restore,
    applyJournal,
    recover,
    step,
    buildDraft,
    canonicalPlan,
    buildOffer,
    prepare,
    startDispatch,
    finalCheck,
    leaves,
    view,
    closable: (state, position) => closableOf(state.engine, state.runtime, position),
    candidates: (state, planId) => {
        const rows = intentsOf(state.engine, planId).flatMap(i => candidatesFor({ engine: state.engine, rt: state.runtime }, i));
        return [...new Set(rows)];
    },
    watched: state => watchedContracts(state.engine),
    unprotected: state => {
        const exits = Object.values(state.engine.plans).filter(p => isLive(p) && p.action.intent === 'exit').map(planPosition);
        return [...new Map(exits.map(p => [positionId(p), p])).values()];
    },
    history: historyOf,
};
