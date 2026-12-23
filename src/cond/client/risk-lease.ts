// src/cond/client/risk-lease.ts — fork：鎖單時暫停伺服器條件單，並定期向引擎續租（桌面與手機共用）。
//
// 1) 鎖單 → 立即呼叫 pause-all；失敗就持續重試，直到成功或使用者解鎖。useLockPause()／lockPauseText() 查詢結果。
//    - 解鎖不會恢復伺服器條件單，要在條件單頁按「恢復」。
//    - 成功之後以引擎回報的 pausedAll 為準（leases 與條件單頁的 status）：已在別處恢復就改為 resumed，不可再說已暫停，也不自動再暫停。
//    - 成功後寫本機標記：重新整理時仍鎖單就不再暫停一次（使用者可能已在別的裝置恢復）；沒有標記（上次沒成功就關頁面）會補做。
//    - 只看「鎖單」（RiskSettings.locked）。當日虧損上限只擋新倉、平倉照常，而 pause-all 會連停損一起停，所以不觸發；
//      改在續租帶 entryBlocked，引擎只停進場。
// 2) 續租 leases：每 30 秒，或鎖單、虧損達上限、停損停利摘要改變時立即送
//    （subscribeRiskSettings 在當日損益變動時也會通知，不必另外定期檢查；手機頁不計算當日損益，一律為 false）。回應的清單寫入 engine-link。
//    clientId 存在這個瀏覽器：重新整理或換分頁接手執行後仍是同一個，伺服器才能更新同一份摘要。
//
// 從未連上引擎（沒有部署）時：只以很長的間隔重試，畫面不顯示任何文字、不跳通知。

import { useSyncExternalStore } from 'react';
import { dailyLossLimitReached, getDailyPnlKnown, getRiskSettings, subscribeRiskSettings } from '../../lib/risk';
import type { BrowserExit } from '../core/model';
import { condApi, type CondFailure } from './api';
import {
    engineSeen, getEngineList, getEnginePause, noteEngineListFailed, recordEngineList, setEngineRefresh, subscribeEngineLink,
} from './engine-link';

const at = (delays: readonly number[], n: number): number => delays[Math.min(Math.max(n, 1), delays.length) - 1]!;

// ───────────────────────── 鎖單 → pause-all ─────────────────────────

export type LockPauseState =
    /** 沒有鎖單 */
    | { phase: 'idle' }
    /** known：這個瀏覽器最近連上過引擎；false 時多半沒有部署，畫面不顯示 */
    | { phase: 'pausing'; known: boolean }
    /** 會繼續重試 */
    | { phase: 'failed'; known: boolean; attempts: number; failure: CondFailure }
    /** paused：這次暫停的筆數；alreadyDispatched：來不及攔下、已在送出或已在場上的筆數 */
    | { phase: 'paused'; paused: number; alreadyDispatched: number; at: number; /** false：重新整理前暫停的，還沒向引擎確認 */ verified?: false }
    /** 仍在鎖單，但引擎的全部暫停已被解除 */
    | { phase: 'resumed'; at: number };

export const PAUSE_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
const PAUSE_RETRY_UNSEEN_MS = [5_000, 60_000, 300_000] as const;
export const PAUSE_TIMEOUT_MS = 8_000;
const PAUSED_KEY = 'sj-cond-lock-paused';

let state: LockPauseState = { phase: 'idle' };
const listeners = new Set<() => void>();
let round = 0;
let wasLocked = false;
let sending = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let notice: ((kind: 'info' | 'err', text: string) => void) | null = null;
let failureShown = false;

function setState(next: LockPauseState): void {
    state = next;
    for (const l of [...listeners]) l();
}

function readMarker(): Extract<LockPauseState, { phase: 'paused' }> | null {
    try {
        const v = JSON.parse(globalThis.localStorage?.getItem(PAUSED_KEY) ?? 'null') as { paused?: unknown; alreadyDispatched?: unknown; at?: unknown } | null;
        if (!v || typeof v.at !== 'number') return null;
        return { phase: 'paused', paused: Number(v.paused) || 0, alreadyDispatched: Number(v.alreadyDispatched) || 0, at: v.at };
    } catch {
        return null;
    }
}
function writeMarker(v: Extract<LockPauseState, { phase: 'paused' }> | null): void {
    try {
        if (v) globalThis.localStorage?.setItem(PAUSED_KEY, JSON.stringify({ paused: v.paused, alreadyDispatched: v.alreadyDispatched, at: v.at }));
        else globalThis.localStorage?.removeItem(PAUSED_KEY);
    } catch {
        // 寫不進去時，重新整理後會再暫停一次，沒有副作用
    }
}

function clearRetry(): void {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
}

async function sendPause(mine: number): Promise<void> {
    if (sending || mine !== round) return;
    clearRetry();
    sending = true;
    const attempts = state.phase === 'failed' ? state.attempts : 0;
    const res = await condApi.pauseAll('riskLocked', { timeoutMs: PAUSE_TIMEOUT_MS });
    sending = false;
    if (mine !== round) {
        // 期間解鎖又再鎖單：由新的一輪自己送
        if (state.phase === 'pausing') void sendPause(round);
        return;
    }
    if (res.ok) {
        const done = {
            phase: 'paused', paused: Number(res.value.paused) || 0,
            alreadyDispatched: Array.isArray(res.value.alreadyDispatched) ? res.value.alreadyDispatched.length : 0, at: Date.now(),
        } as const;
        writeMarker(done);
        setState(done);
        notice?.('info', lockPauseText(done)!);
        return;
    }
    const failed = { phase: 'failed', known: engineSeen(), attempts: attempts + 1, failure: res.failure } as const;
    setState(failed);
    if (failed.known && !failureShown) {
        failureShown = true;
        notice?.('err', `${lockPauseText(failed)!}；會持續重試`);
    }
    retryTimer = setTimeout(() => { retryTimer = null; void sendPause(mine); }, at(failed.known ? PAUSE_RETRY_MS : PAUSE_RETRY_UNSEEN_MS, failed.attempts));
}

/** 暫停成功之後，引擎回報的狀態較新時以它為準 */
function syncEnginePause(): void {
    const engine = getEnginePause();
    if (!engine || (state.phase !== 'paused' && state.phase !== 'resumed') || engine.at <= state.at) return;
    if (engine.on) {
        if (state.phase === 'resumed') setState({ phase: 'paused', paused: 0, alreadyDispatched: 0, at: engine.at });
        else if (state.verified === false) setState({ phase: 'paused', paused: state.paused, alreadyDispatched: state.alreadyDispatched, at: state.at });
        return;
    }
    if (state.phase === 'resumed') return;
    const tell = state.verified !== false;
    const resumed = { phase: 'resumed', at: engine.at } as const;
    setState(resumed);
    if (tell) notice?.('err', lockPauseText(resumed)!);
}

/** 立即再試一次（失敗中才有作用） */
export function retryLockPause(): void {
    if (state.phase === 'failed') void sendPause(round);
}

export interface LockPauseOptions {
    /** 等這麼久再送；期間其他視窗已完成就不送（彈出視窗用） */
    delayMs?: number;
    /** 有引擎時才會呼叫：成功一次、第一次失敗一次、暫停被解除一次 */
    notice?: (kind: 'info' | 'err', text: string) => void;
}

/** 啟動鎖單連動；每個視窗呼叫一次 */
export function startLockPause(options: LockPauseOptions = {}): void {
    notice = options.notice ?? null;
    const begin = () => {
        round += 1;
        const mine = round;
        failureShown = false;
        setState({ phase: 'pausing', known: engineSeen() });
        if (!options.delayMs) { void sendPause(mine); return; }
        clearRetry();
        retryTimer = setTimeout(() => {
            retryTimer = null;
            const done = readMarker();
            if (mine !== round) return;
            if (done) setState(done);
            else void sendPause(mine);
        }, options.delayMs);
    };
    const check = () => {
        const locked = getRiskSettings().locked;
        if (locked === wasLocked) return;
        wasLocked = locked;
        if (locked) { begin(); return; }
        round += 1; // 解鎖：停止重試；不恢復伺服器條件單
        clearRetry();
        writeMarker(null);
        setState({ phase: 'idle' });
    };
    wasLocked = getRiskSettings().locked;
    if (wasLocked) {
        const done = readMarker();
        if (done) { setState({ ...done, verified: false }); syncEnginePause(); }
        else begin();
    } else {
        writeMarker(null);
    }
    subscribeRiskSettings(check);
    // 引擎恢復連線、網路恢復、回到前景：不等下一次重試
    let seenList = getEngineList();
    subscribeEngineLink(() => {
        syncEnginePause();
        const list = getEngineList();
        if (list === seenList) return;
        seenList = list;
        if (list && !list.failed) retryLockPause();
    });
    wakeups.add(() => { if (engineSeen()) retryLockPause(); });
    watchWakeups();
}

export function getLockPause(): LockPauseState {
    return state;
}
export function subscribeLockPause(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
export function useLockPause(): LockPauseState {
    return useSyncExternalStore(subscribeLockPause, getLockPause, getLockPause);
}

/** 鎖單了但伺服器條件單沒有暫停：狀態列要標示 */
export const lockPauseWarns = (s: LockPauseState): boolean => s.phase === 'resumed' || (s.phase === 'failed' && s.known);

/** 給畫面的一句話；沒有鎖單或從未連上引擎時為 null（不顯示） */
export function lockPauseText(s: LockPauseState): string | null {
    switch (s.phase) {
        case 'idle':
            return null;
        case 'pausing':
            return s.known ? '正在暫停伺服器條件單…' : null;
        case 'failed':
            if (!s.known) return null;
            return s.failure.kind === 'rejected' ? `伺服器條件單尚未暫停：${s.failure.message}` : '伺服器條件單尚未暫停，請檢查連線';
        case 'resumed':
            return '伺服器條件單目前沒有暫停（可能已在其他裝置恢復），條件成立時仍會動作；要暫停請到「條件單」按「全部暫停」';
        case 'paused': {
            if (s.verified === false) return '鎖單時已送出暫停，正在確認伺服器條件單目前的狀態…';
            // 重試時引擎可能已在前一次暫停，這次回 0 筆：不寫「0 筆」以免誤會
            const head = s.paused > 0 ? `伺服器條件單已暫停 ${s.paused} 筆` : '伺服器條件單已全部暫停';
            return s.alreadyDispatched > 0 ? `${head}；另有 ${s.alreadyDispatched} 筆已在送出，請到委託頁查看` : head;
        }
    }
}

// ───────────────────────── 續租 ─────────────────────────

export const LEASE_RENEW_MS = 30_000;
const LEASE_RETRY_MS = [2_000, 5_000, 10_000, 15_000, 30_000] as const;
/** 從未連上引擎：1、5 分鐘，之後每 10 分鐘 */
export const LEASE_RETRY_UNSEEN_MS = [60_000, 300_000, 600_000] as const;
const CLIENT_KEY = 'sj-cond-client-id';

export type LeaseRole = 'desktop' | 'mobile';

export interface LeaseConfig {
    role: LeaseRole;
    label: string;
    /** 停損停利摘要；null 表示這個頁面看不到（手機），不是沒有 */
    exits: () => BrowserExit[] | null;
}

let volatileId: string | null = null;
/** 這個瀏覽器的識別碼；桌面與手機頁分開，手機的 null 才不會蓋掉桌面的摘要 */
export function leaseClientId(role: LeaseRole): string {
    let id = volatileId;
    try {
        id = globalThis.localStorage?.getItem(CLIENT_KEY) ?? id;
    } catch {
        // 用記憶體的
    }
    if (!id || !/^[0-9a-f]{32}$/.test(id)) {
        id = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
        try {
            globalThis.localStorage?.setItem(CLIENT_KEY, id);
        } catch {
            // 同上
        }
    }
    volatileId = id;
    return `${role}-${id}`;
}

let lease: LeaseConfig | null = null;
let leaseTimer: ReturnType<typeof setTimeout> | null = null;
let leaseSending = false;
let leaseFailures = 0;
/** 引擎最後收到的內容；null＝還沒成功過或最近一次失敗 */
let sentSignature: string | null = null;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
/** 手機在背景時停止；桌面的執行視窗在背景仍要續租 */
const leaseAsleep = () => lease?.role === 'mobile' && hidden();

const LOSS_KEY = 'sj-cond-loss-limit-day';
/** 重新整理後要幾秒才讀到當日損益：讀到之前沿用今天已達上限的記錄，不可先回報沒有達到而讓引擎恢復進場 */
function entryBlocked(): boolean {
    const reached = dailyLossLimitReached();
    if (lease!.role === 'mobile') return reached;
    const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
    try {
        const marked = globalThis.localStorage?.getItem(LOSS_KEY) ?? null;
        if (reached) {
            if (marked !== today) globalThis.localStorage?.setItem(LOSS_KEY, today);
            return true;
        }
        if (marked === null) return false;
        const { enabled, maxDailyLoss } = getRiskSettings();
        if (marked === today && enabled && maxDailyLoss > 0 && !getDailyPnlKnown()) return true;
        globalThis.localStorage?.removeItem(LOSS_KEY);
    } catch {
        // 沒有記錄可用，只看目前的損益
    }
    return reached;
}
const payload = () => ({ locked: getRiskSettings().locked, entryBlocked: entryBlocked(), exits: lease!.exits() });

async function sendLease(): Promise<void> {
    if (!lease || leaseSending || leaseAsleep()) return;
    if (leaseTimer !== null) clearTimeout(leaseTimer);
    leaseTimer = null;
    leaseSending = true;
    const requestedAt = Date.now();
    const body = payload();
    const res = await condApi.lease({ clientId: leaseClientId(lease.role), label: lease.label, ...body });
    leaseSending = false;
    const valid = res.ok && Array.isArray(res.value.watched) && Array.isArray(res.value.engineExits);
    if (valid) {
        leaseFailures = 0;
        sentSignature = JSON.stringify(body);
        recordEngineList({
            requestedAt, watched: res.value.watched, engineExits: res.value.engineExits,
            conflicts: Array.isArray(res.value.conflicts) ? res.value.conflicts : [],
            pausedAll: res.value.pausedAll === true, safeMode: res.value.safeMode === true,
        });
        // 送出期間又有變動：立刻補送
        if (JSON.stringify(payload()) !== sentSignature) { void sendLease(); return; }
    } else {
        leaseFailures += 1;
        sentSignature = null;
        noteEngineListFailed();
    }
    if (leaseAsleep()) return;
    const delay = valid ? LEASE_RENEW_MS : at(engineSeen() ? LEASE_RETRY_MS : LEASE_RETRY_UNSEEN_MS, leaseFailures);
    leaseTimer = setTimeout(() => { leaseTimer = null; void sendLease(); }, delay);
}

/** 內容有變動就立即送；失敗中不送，照重試間隔 */
export function leaseChanged(): void {
    if (!lease || leaseSending || sentSignature === null) return;
    if (JSON.stringify(payload()) !== sentSignature) void sendLease();
}

/** 開始續租；一個頁面只能有一個 */
export function startLease(config: LeaseConfig): void {
    if (lease) return;
    lease = config;
    setEngineRefresh(() => void sendLease());
    subscribeRiskSettings(leaseChanged);
    wakeups.add(() => {
        // 沒有部署時照原本的間隔；計時器已被停掉（手機背景）才重新送
        if (engineSeen() || leaseTimer === null) void sendLease();
    });
    if (config.role === 'mobile') sleepers.add(() => {
        // 沒有部署時不取消計時器，回前景才不會每次都多一個請求
        if (!engineSeen()) return;
        if (leaseTimer !== null) clearTimeout(leaseTimer);
        leaseTimer = null;
    });
    watchWakeups();
    void sendLease();
}

// ───────────────────────── 回前景、恢復連線 ─────────────────────────

const wakeups = new Set<() => void>();
const sleepers = new Set<() => void>();
let watching = false;
function watchWakeups(): void {
    if (watching) return;
    watching = true;
    const wake = () => { for (const f of wakeups) f(); };
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (hidden()) for (const f of sleepers) f();
            else wake();
        });
    }
    if (typeof window !== 'undefined') window.addEventListener('online', wake);
}
