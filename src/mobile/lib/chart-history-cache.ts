// src/mobile/lib/chart-history-cache.ts — 手機圖表歷史的有上限快取（規格 §9.3、§9.4）
//
// src/lib/chart-history.ts 的 fetchChartHistory() 以 (apiBase, contract, 起訖, revision) 為 key 永久保存每份回應，
// 要累積到 100 份才淘汰最舊的，且沒有清除 API。手機每次回前景、離開交易頁逾 60 秒再回來、補抓缺口都會換新
// revision 背景重抓（chart-history-freshness.ts），舊 revision 之後再也用不到，記憶體會隨使用時間階梯式成長
// （日 K 一份約 2–3 MB：股票 120 天約 2.2 萬根、期權 35 天約 2.9 萬根 1 分 K）。手機因此不經過那份快取，改在這裡直接呼叫 fetchKbars()：
//   - 依 (apiBase, 商品, 起訖) 分組；每組只保留「最新一份成功的回應」＋進行中的查詢。
//   - revision 單調遞增（nextChartHistoryRevision）。要求的 revision ≤ 已成功的 revision 時直接給較新的那份
//     （沿用快取的語意本來就是「至少這麼新」）；更大的 revision 才發出查詢。
//   - 查詢成功後丟掉同組較舊的那份；失敗只丟掉這次的查詢（保留上一份成功的，背景重抓失敗時畫面仍可沿用）。
//   - 最多保留 MAX_HISTORY_GROUPS 組（最近使用者優先）。
// 記憶體上限：MAX_HISTORY_GROUPS ×（1 份成功回應＋最多 1 份進行中），全部是日 K 時最壞約 8 × 2 × 3 MB ≈ 48 MB，
// 實際通常只有目前與最近幾個 (商品, 週期) 各一份；不再隨 revision 次數成長。
// 日 K 往左載入的更早資料不進這份快取（chart-daily-older.ts）：每段收到後聚合成日 K 就丟掉分鐘資料，
// 同時最多一段在處理（約 3 MB），留下的日 K 最多 12 檔、每檔約 730 根，合計約 1 MB。
// 美股（region US）：不呼叫 fetchKbars（台股 kbars 含美股就丟錯），改走 fetchUsKbars（只有 1 分 K、一次 30 天自動分段）
// → usCandlesToKbars（紐約牆鐘、台股 kbars 欄位形狀）；分組另加 region 與 usExtended（含盤前盤後與一般盤分開快取）。
// 每日查詢流量用完（#650）時查詢回空、沒有錯誤，或只回得到伺服器本機存過的那幾天：回空、或最後一根比上一份成功的還舊時先問流量，
// 用完或查不到流量就丟 EmptyAnswerError（當成失敗：不快取、不蓋掉上一份），流量還有才照原樣回傳。
// 美股歷史不支援時 fetchUsKbars 丟 UsHistoryUnavailable（呼叫端以 isUsHistoryUnavailable 顯示專屬狀態）。

import { usCandlesToKbars } from '../../lib/chart-history';
import { confirmEmpty } from '../../lib/quote-quota';
import { getApiBase } from '../../lib/runtime';
import { fetchKbars } from '../../lib/shioaji';
import type { ContractBase } from '../../lib/types/contract';
import type { KBars } from '../../lib/types/market';
import { usKbarSessions } from '../../lib/us/us-chart-session';
import { fetchUsKbars } from '../../lib/us/us-history';

/** 最多保留幾組 (商品, 起訖) 的歷史 */
export const MAX_HISTORY_GROUPS = 8;

interface Slot {
    revision: number;
    promise: Promise<KBars>;
}

interface Group {
    /** 最新一份成功的回應 */
    settled: Slot | null;
    /** 那份回應最後一根的時間 */
    last: string;
    /** 進行中的查詢（revision → slot） */
    pending: Map<number, Slot>;
}

const groups = new Map<string, Group>();

function groupKey(contract: ContractBase, start: string, end: string, usExtended: boolean): string {
    let base = '';
    try {
        base = getApiBase();
    } catch {
        // 取不到 API 位址時 fetchKbars 本身也會失敗；分組不受影響
    }
    const key: unknown[] = [base, contract.security_type, contract.exchange, contract.code, start, end];
    if (contract.region === 'US') key.push('US', usExtended);
    return JSON.stringify(key);
}

function touch(key: string, g: Group) {
    groups.delete(key);
    groups.set(key, g);
    while (groups.size > MAX_HISTORY_GROUPS) groups.delete(groups.keys().next().value!);
}

/**
 * 與 fetchChartHistory() 相同的呼叫方式；同一組只保留最新一份成功的回應。
 * revision 相同或較舊、且已有成功回應時不再發出查詢。usExtended：美股含盤前盤後（台股忽略）。
 */
export function fetchMobileChartHistory(
    contract: ContractBase,
    start: string,
    end: string,
    opts: { timeoutMs?: number; revision: number; usExtended?: boolean },
): Promise<KBars> {
    const us = contract.region === 'US';
    const usExtended = us && opts.usExtended === true;
    const key = groupKey(contract, start, end, usExtended);
    const g = groups.get(key) ?? { settled: null, last: '', pending: new Map<number, Slot>() };
    touch(key, g);
    const { revision } = opts;
    if (g.settled && g.settled.revision >= revision) return g.settled.promise;
    const inflight = g.pending.get(revision);
    if (inflight) return inflight.promise;

    const answer: Promise<KBars> = us
        ? fetchUsKbars(contract, start, end, { timeoutMs: opts.timeoutMs, sessions: usExtended ? usKbarSessions('all') : undefined }).then(usCandlesToKbars)
        : fetchKbars(contract, start, end, { timeoutMs: opts.timeoutMs });
    const promise = confirmEmpty(answer, k => {
        const last = k.datetime[k.datetime.length - 1];
        return !last || last < g.last;
    });
    const slot: Slot = { revision, promise };
    g.pending.set(revision, slot);
    promise.then(
        k => {
            g.pending.delete(revision);
            if (!g.settled || g.settled.revision < revision) {
                g.settled = slot;
                g.last = k.datetime[k.datetime.length - 1] ?? '';
            }
            // 較舊的進行中查詢之後也用不到（成功也不會蓋掉較新的這份）
            for (const r of [...g.pending.keys()]) if (r < revision) g.pending.delete(r);
        },
        () => {
            g.pending.delete(revision);
        },
    );
    return promise;
}

/** 測試用：目前保留的回應份數（成功＋進行中） */
export function cachedHistoryCountForTest(): number {
    let n = 0;
    for (const g of groups.values()) n += (g.settled ? 1 : 0) + g.pending.size;
    return n;
}

/** 測試用 */
export function resetMobileChartHistoryForTest(): void {
    groups.clear();
}
