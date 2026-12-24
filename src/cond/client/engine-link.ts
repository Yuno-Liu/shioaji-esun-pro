// src/cond/client/engine-link.ts — fork：這個頁面對條件單伺服器的認識（記憶體＋一個本機標記）。
//
// 只存狀態、不發請求、不匯入 src/lib：trigger-engine（經 exit-guard）、手機首屏與 store 都會載入它。
//
// 兩個層次要分清楚：
// - getEngineList()：這個頁面最近一次成功讀到的清單與它是否還可信（failed、safeMode、時間）。exit-guard 只看這個，
//   不可信時一律放行，所以停用伺服器後不會擋住瀏覽器的停損停利。
// - engineSeen()：這個瀏覽器最近 7 天連上過，或最近讀到的條件還在有效期限內。只用來決定要不要顯示入口、
//   「尚未暫停」這類文字與輪詢的間隔。

import type { ContractRef, PositionKey } from '../core/model';

const SEEN_KEY = 'sj-cond-engine-seen';
const SEEN_TTL_MS = 7 * 24 * 3600_000;
/** 還沒結束的條件中最晚的有效期限（毫秒）；沒有就不存 */
const OPEN_UNTIL_KEY = 'sj-cond-open-until';

export interface EngineList {
    /** 請求送出的時間：清單內容至少和這個時間一樣新 */
    requestedAt: number;
    watched: readonly ContractRef[];
    engineExits: readonly PositionKey[];
    /** 伺服器認定有衝突的條件（plan id） */
    conflicts: readonly string[];
    pausedAll: boolean;
    safeMode: boolean;
    /** 之後的讀取失敗：引擎可能已停止，清單不可再當成現況 */
    failed?: boolean;
}

/** 引擎最近一次回報的「全部暫停」；at 是請求送出的時間 */
export interface EnginePause { on: boolean; at: number }

let list: EngineList | null = null;
let pause: EnginePause | null = null;
let contacted = false;
let refresh: (() => void) | null = null;
const listeners = new Set<() => void>();

function readTime(key: string): number | null {
    try {
        const at = Number(globalThis.localStorage?.getItem(key));
        return Number.isFinite(at) && at > 0 ? at : null;
    } catch {
        return null;
    }
}
let seenAt = readTime(SEEN_KEY);
let openUntil = readTime(OPEN_UNTIL_KEY);

function writeTime(key: string, at: number | null): void {
    try {
        if (at === null) globalThis.localStorage?.removeItem(key);
        else globalThis.localStorage?.setItem(key, String(at));
    } catch {
        // 不能寫入時只影響重新整理後的入口與說明文字
    }
}
function writeSeen(at: number | null): void {
    seenAt = at;
    writeTime(SEEN_KEY, at);
}

function emit(): void {
    for (const l of [...listeners]) l();
}

/** 收到引擎自己的回應（成功或引擎的錯誤格式） */
export function noteEngineContact(now = Date.now()): void {
    const first = !contacted;
    contacted = true;
    if (first || seenAt === null || now - seenAt > 3600_000 || now < seenAt) writeSeen(now);
    if (first) emit();
}

/** 網站沒有 /cond/（404 或回了網頁）。這個頁面連上過時不清除，避免一次異常就當成沒有部署 */
export function noteEngineAbsent(): void {
    if (contacted || seenAt === null) return;
    writeSeen(null);
    noteOpenPlans(null);
    emit();
}

/** 讀到清單後記下還沒結束的條件最晚到什麼時候；沒有就傳 null */
export function noteOpenPlans(until: number | null): void {
    if (until === openUntil) return;
    openUntil = until;
    writeTime(OPEN_UNTIL_KEY, until);
}

/** 上次讀到的條件還沒結束，而且還在有效期限內（重新整理後、連不到伺服器時也知道） */
export function hasKnownOpenPlans(now = Date.now()): boolean {
    return openUntil !== null && now < openUntil;
}

/** 這個瀏覽器最近連上過條件單伺服器 */
export function engineSeen(now = Date.now()): boolean {
    return contacted || (seenAt !== null && now - seenAt < SEEN_TTL_MS) || hasKnownOpenPlans(now);
}

/** 成功的 leases 回應 */
export function recordEngineList(next: EngineList): void {
    // 較早送出的請求晚到時不可蓋掉較新的清單（清單時間在未來＝時鐘往回調過，不比較）
    if (list && next.requestedAt < list.requestedAt && list.requestedAt <= Date.now()) return;
    list = next;
    notePausedAll(next.pausedAll, next.requestedAt, false);
    emit();
}

/** 最近一次讀清單失敗（連不到或被拒絕） */
export function noteEngineListFailed(): void {
    if (!list || list.failed) return;
    list = { ...list, failed: true };
    emit();
}

/** leases 與 status 回應的 pausedAll；較早送出的請求晚到時不採用 */
export function notePausedAll(on: boolean, requestedAt: number, notify = true): void {
    if (pause && requestedAt < pause.at && pause.at <= Date.now()) return;
    const changed = pause?.on !== on;
    pause = { on, at: requestedAt };
    if (changed && notify) emit();
}

export function getEnginePause(): EnginePause | null {
    return pause;
}

export function getEngineList(): EngineList | null {
    return list;
}

/** 清單內容多久以前；時鐘倒退時視為不可用 */
export function engineListAge(now = Date.now()): number {
    if (!list) return Number.POSITIVE_INFINITY;
    const age = now - list.requestedAt;
    return age >= -1000 ? Math.max(0, age) : Number.POSITIVE_INFINITY;
}

/** risk-lease 登記；exit-guard 發現清單過期時請它立刻重讀 */
export function setEngineRefresh(handler: (() => void) | null): void {
    refresh = handler;
}
export function requestEngineRefresh(): void {
    refresh?.();
}

export function subscribeEngineLink(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 只給測試用 */
export function resetEngineLinkForTest(): void {
    list = null;
    pause = null;
    contacted = false;
    refresh = null;
    seenAt = readTime(SEEN_KEY);
    openUntil = readTime(OPEN_UNTIL_KEY);
    listeners.clear();
}
