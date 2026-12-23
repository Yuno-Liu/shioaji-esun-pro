// src/cond/client/store.ts — fork：條件單清單與引擎狀態的輪詢（手機畫面用；延遲載入，不可由首屏靜態匯入）。
//
// 用法
//   const cond = useCond('page');         // 條件單頁：每 5 秒讀狀態與清單
//   const cond = useCond('background');   // 其他頁（徽章、平倉提示）：每 15 秒，而且只在有未結束的條件時
//   cond.stale / cond.dataAt              // 不是現況時要標示「資料時間」並停用建立；不可把舊清單當成目前狀態
//   applyPlanView(view)                   // 寫入成功後先套用回傳的 PlanView
//   condNow()                         // 用伺服器時間校正過的現在；判斷到期、過期一律用它，手機時鐘可能不準
//   await refreshCond()                   // 寫入結果不明、arm、全部暫停／恢復之後：立即重讀（回傳時已是呼叫之後的資料）
//
// - 頁面隱藏時停止並取消進行中的讀取；回到前景立即讀一次，讀到之前 stale 為 true。
// - 清單帶 rev 省流量；任何一次讀取失敗後改讀完整清單（引擎可能重啟過）。
// - 失敗時保留上次清單（stale: true），failure 說明原因：unreachable＝狀態未知，rejected＝引擎拒絕。
// - 從未連上引擎（沒有部署）：背景輪詢不重試，條件單頁把間隔拉長到 60 秒。
// - 這裡不跳通知。

import { useEffect, useSyncExternalStore } from 'react';
import type { EngineStatus, PlanStatus, PlanView } from '../core/model';
import { condApi, type CondFailure } from './api';
import { engineSeen, notePausedAll } from './engine-link';

export type CondMode = 'page' | 'background';

export interface CondSnapshot {
    /**
     * idle：還沒讀過；loading：第一次讀取中；ok：最近一次讀取成功；
     * unreachable：連不到引擎；rejected：引擎拒絕讀取（例如 FORBIDDEN）
     */
    connection: 'idle' | 'loading' | 'ok' | 'unreachable' | 'rejected';
    /** 這個瀏覽器最近連上過引擎；false 且 unreachable 時多半是沒有部署 */
    deployed: boolean;
    status: EngineStatus | null;
    /** null：還沒讀到過 */
    plans: PlanView[] | null;
    /** 最近一次成功讀取「送出請求」的時間；畫面標示資料時間用 */
    dataAt: number | null;
    /** true：清單不可當成目前狀態（沒讀到過、最近一次失敗、太久沒更新、剛回到前景） */
    stale: boolean;
    /** 最近一次讀取的失敗原因；成功後為 null */
    failure: CondFailure | null;
}

export const COND_POLL_MS: Readonly<Record<CondMode, number>> = { page: 5_000, background: 15_000 };
/** 這麼久沒有成功讀取就標示過期（約三次輪詢） */
export const COND_STALE_MS: Readonly<Record<CondMode, number>> = { page: 15_000, background: 45_000 };
const UNSEEN_PAGE_DELAYS_MS = [15_000, 30_000, 60_000] as const;
const UNSEEN_BACKGROUND_GAP_MS = 5 * 60_000;

const ENDED: ReadonlySet<PlanStatus> = new Set<PlanStatus>(['done', 'expired', 'cancelled']);
const EMPTY: CondSnapshot = { connection: 'idle', deployed: false, status: null, plans: null, dataAt: null, stale: true, failure: null };

let snapshot: CondSnapshot = EMPTY;
const listeners = new Set<() => void>();
const users: Record<CondMode, number> = { page: 0, background: 0 };
let rev: number | null = null;
let failures = 0;
let lastAttemptAt = 0;
/** 本地套用過寫入結果：在它之前送出的清單讀取不可蓋回舊資料 */
let localChanges = 0;
/** 伺服器時間減手機時間；以請求與回應的中點估計 */
let clockOffset = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let staleTimer: ReturnType<typeof setTimeout> | null = null;
let current: { abort: AbortController; done: Promise<void> } | null = null;
let watchingVisibility = false;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const mode = (): CondMode => (users.page > 0 ? 'page' : 'background');
const active = () => users.page + users.background > 0;

function set(patch: Partial<CondSnapshot>): void {
    const next = { ...snapshot, ...patch };
    if ((Object.keys(next) as (keyof CondSnapshot)[]).every(k => Object.is(next[k], snapshot[k]))) return;
    snapshot = next;
    for (const l of [...listeners]) l();
}

/** 有還沒結束的條件，或有需要處理的項目 */
export function hasOpenPlans(s: Pick<CondSnapshot, 'plans' | 'status'> = snapshot): boolean {
    return (s.status?.attention ?? 0) > 0 || !!s.plans?.some(v => !ENDED.has(v.plan.status));
}

function clearTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
}

function schedule(): void {
    clearTimer();
    if (!active() || hidden()) return;
    const m = mode();
    const failed = snapshot.failure !== null;
    let delay: number;
    if (failed && !engineSeen()) {
        if (m === 'background') return;
        delay = UNSEEN_PAGE_DELAYS_MS[Math.min(failures, UNSEEN_PAGE_DELAYS_MS.length) - 1] ?? UNSEEN_PAGE_DELAYS_MS[0];
    } else {
        // 背景只在有未結束的條件時繼續；還沒讀到過清單就先維持，否則看不到待處理項目
        if (m === 'background' && snapshot.plans !== null && !hasOpenPlans()) return;
        delay = COND_POLL_MS[m];
    }
    timer = setTimeout(() => { timer = null; void read(); }, delay);
}

function armStale(): void {
    if (staleTimer !== null) clearTimeout(staleTimer);
    staleTimer = setTimeout(() => { staleTimer = null; set({ stale: true }); }, COND_STALE_MS[mode()]);
}

async function readOnce(signal: AbortSignal): Promise<void> {
    const startedAt = Date.now();
    const changes = localChanges;
    lastAttemptAt = startedAt;
    const known = snapshot.plans !== null && rev !== null ? rev : undefined;
    const statusRead = condApi.status({ signal });
    // 條件單頁兩個一起讀；背景先看狀態的 rev，有變動才讀清單
    const together = mode() === 'page' ? condApi.plans(known, { signal }) : null;
    const status = await statusRead;
    if (status.ok && !signal.aborted) {
        const { now, pausedAll } = status.value;
        if (Number.isFinite(now)) clockOffset = Math.round(now - (startedAt + Date.now()) / 2);
        if (typeof pausedAll?.on === 'boolean') notePausedAll(pausedAll.on, startedAt);
    }
    const unchanged = status.ok && known !== undefined && status.value.rev === known;
    const plans = together ? await together : !status.ok ? null : unchanged ? null : await condApi.plans(known, { signal });
    if (signal.aborted) return;

    const failure = !status.ok ? status.failure : plans && !plans.ok ? plans.failure : null;
    if (failure || !status.ok) {
        failures += 1;
        rev = null;
        set({ connection: failure?.kind === 'rejected' ? 'rejected' : 'unreachable', deployed: engineSeen(), failure, stale: true });
        return;
    }
    if (changes !== localChanges) {
        // 讀取期間套用過寫入結果：這份可能是更早的內容，重讀一次
        await readOnce(signal);
        return;
    }
    failures = 0;
    const body = plans?.ok ? plans.value : null;
    if (body) {
        // rev 相同時引擎回 null；手上沒有清單卻拿到 null 就當成下次要完整讀取
        rev = body.plans !== null || snapshot.plans !== null ? body.rev : null;
    }
    set({
        connection: 'ok', deployed: true, failure: null, stale: false, dataAt: startedAt,
        status: status.value, plans: body?.plans ?? snapshot.plans,
    });
    armStale();
}

function read(): Promise<void> {
    if (current) return current.done;
    clearTimer();
    if (snapshot.connection === 'idle') set({ connection: 'loading' });
    const abort = new AbortController();
    const run = { abort, done: Promise.resolve() };
    run.done = readOnce(abort.signal).finally(() => {
        if (current !== run) return;
        current = null;
        schedule();
    });
    current = run;
    return run.done;
}

function stopReading(): void {
    clearTimer();
    current?.abort.abort();
    current = null;
    if (snapshot.connection === 'loading') set({ connection: 'idle' });
}

function onVisibility(): void {
    if (hidden()) {
        stopReading();
        return;
    }
    if (!active()) return;
    if (snapshot.dataAt !== null) set({ stale: true });
    // 沒有部署引擎時，不在每次回前景都多一個失敗的請求
    if (mode() === 'background' && snapshot.failure && !engineSeen() && Date.now() - lastAttemptAt < UNSEEN_BACKGROUND_GAP_MS) return;
    void read();
}

/** 開始輪詢；回傳停止函式。多個畫面可以同時使用，任一個是 page 就每 5 秒 */
export function startCondPolling(m: CondMode): () => void {
    users[m] += 1;
    if (!watchingVisibility && typeof document !== 'undefined') {
        watchingVisibility = true;
        document.addEventListener('visibilitychange', onVisibility);
    }
    if (!hidden()) {
        const fresh = snapshot.dataAt !== null && !snapshot.stale && Date.now() - snapshot.dataAt < COND_POLL_MS[m];
        const wait = m === 'background' && snapshot.failure && !engineSeen() && Date.now() - lastAttemptAt < UNSEEN_BACKGROUND_GAP_MS;
        if (fresh || wait) schedule();
        else void read();
    }
    let stopped = false;
    return () => {
        if (stopped) return;
        stopped = true;
        users[m] -= 1;
        if (active()) schedule();
        else stopReading();
    };
}

const inFlight = (): Promise<void> | null => current?.done ?? null;

/** 立即重讀（取消進行中的讀取）；完成時快照是呼叫之後才送出的讀取結果 */
export async function refreshCond(): Promise<CondSnapshot> {
    current?.abort.abort();
    current = null;
    await read();
    // 等待期間又被另一次 refreshCond 取代：等到最後那一次完成
    for (let next = inFlight(); next; next = inFlight()) await next;
    return snapshot;
}

/** 套用寫入成功後回傳的 PlanView（也接受詳細頁的回應）；比手上舊的不套用 */
export function applyPlanView(view: PlanView): void {
    localChanges += 1;
    const { plan, leaves, intents, cancels } = view;
    const list = snapshot.plans ?? [];
    const at = list.findIndex(v => v.plan.id === plan.id);
    if (at >= 0 && list[at]!.plan.rev > plan.rev) return;
    const next = { plan, leaves, intents, cancels };
    if (snapshot.plans === null) return; // 還沒有清單：不可用一筆冒充完整清單，等讀取
    set({ plans: at >= 0 ? list.map((v, i) => (i === at ? next : v)) : [next, ...list] });
}

/** 現在的伺服器時間；還沒讀到狀態時是手機的時間 */
export const condNow = (): number => Date.now() + clockOffset;

export function getCondSnapshot(): CondSnapshot {
    return snapshot;
}

export function subscribeCond(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 只讀快照，不啟動輪詢 */
export function useCondSnapshot(): CondSnapshot {
    return useSyncExternalStore(subscribeCond, getCondSnapshot, getCondSnapshot);
}

/** 讀快照並在元件掛載期間輪詢 */
export function useCond(m: CondMode): CondSnapshot {
    useEffect(() => startCondPolling(m), [m]);
    return useCondSnapshot();
}

/** 只給測試用 */
export function resetCondStoreForTest(): void {
    stopReading();
    if (staleTimer !== null) clearTimeout(staleTimer);
    staleTimer = null;
    if (watchingVisibility && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    watchingVisibility = false;
    snapshot = EMPTY;
    listeners.clear();
    users.page = 0;
    users.background = 0;
    rev = null;
    failures = 0;
    lastAttemptAt = 0;
    localChanges = 0;
    clockOffset = 0;
}
