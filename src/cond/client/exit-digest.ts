// src/cond/client/exit-digest.ts — fork：這個瀏覽器目前的停損停利摘要（只在執行視窗使用）。
//
// 來源是觸價引擎與括號單的記憶體快照，不改上游。涵蓋觸價單、圖表停損停利、二擇一、括號單、收盤前平倉與待確認。
// 不列入：到價警示、新倉、已暫停（恢復時由 exit-guard 檢查）、缺少帳戶而不會執行的舊資料、其他伺服器位址的單。
// 內容只有部位，不含價格與數量，帳戶只有雜湊 key；同一部位、同一來源只留一筆（請求本文上限 64 KiB）。
// 只能由桌面入口匯入：它會載入 trigger-engine。

import { getBrackets } from '../../lib/bracket';
import { isLive } from '../../lib/bracket-core';
import { envBase } from '../../lib/protection-env';
import { getApiBase } from '../../lib/runtime';
import { getTriggers } from '../../lib/trigger-engine';
import type { BrowserExit } from '../core/model';
import { bracketExit, triggerExit } from './exit-shape';

type Triggers = ReturnType<typeof getTriggers>;
type Brackets = ReturnType<typeof getBrackets>;

export function buildExitDigest(triggers: Triggers, brackets: Brackets, base: string): BrowserExit[] {
    const out = new Map<string, BrowserExit>();
    const add = (e: BrowserExit | null) => {
        if (!e) return;
        const key = JSON.stringify([e.source, e.env, e.accountKey, e.code, e.side, e.lot, e.cond]);
        if (!out.has(key)) out.set(key, e);
    };
    for (const t of triggers) if (!t.paused && !t.suspended && t.env && envBase(t.env) === base) add(triggerExit(t));
    for (const p of brackets) if (!p.dismissed && envBase(p.env) === base && isLive(p)) add(bracketExit(p));
    return [...out.values()];
}

let cache: { triggers: Triggers; brackets: Brackets; exits: BrowserExit[] } | null = null;
/** 目前的摘要；快照沒有變動時回傳同一個陣列 */
export function currentExitDigest(): BrowserExit[] {
    const triggers = getTriggers();
    const brackets = getBrackets();
    if (!cache || cache.triggers !== triggers || cache.brackets !== brackets) {
        cache = { triggers, brackets, exits: buildExitDigest(triggers, brackets, getApiBase()) };
    }
    return cache.exits;
}
