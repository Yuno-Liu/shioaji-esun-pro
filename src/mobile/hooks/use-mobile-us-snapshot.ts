// src/mobile/hooks/use-mobile-us-snapshot.ts — 美股快照（帶狀態；美股交易頁的報價摘要列用，延遲 chunk）
//
// 上游 useUsSnapshot（src/hooks/use-us-snapshot.ts）會吞掉錯誤、沒有狀態，手機需要區分「載入中／有資料／沒有資料／
// 伺服器不支援／失敗」，所以自寫；請求一樣走 fetchUsSnapshotShared（15 秒共用，報價、一檔等同時開著時只打一次）。
// - 第一次（或換商品）：不強制（共用快取內的那筆可直接用）。
// - 美東時段界線（04:00、09:30、16:00、20:00 ET）、回前景（refreshKey＝ResumeGate 的 resumeSeq 改變）、retry()：強制重抓；
//   時段界線另在 30 秒後再抓一次（伺服器剛過界線可能還沒換，同上游）。
// - 晚回來的舊快照不蓋掉較新的那筆（isNewerSnapshot：先比交易日再比時間）。重抓失敗或回空時保留已有的那筆。
// - 抓到交易日與參考價時記下（noteUsReference）：即時 tick 的延長時段漲跌、圖表走勢基準線（knownUsReference）都靠它。
// - StrictMode 開發模式的 effect 重跑：依賴沒變時不強制（共用快取接住），不重複送出。
// - 每日查詢流量用完（#650）時回空、沒有錯誤：狀態 error（不是「沒有資料」），恢復後自動重查一次。
// 狀態：loading（還沒有結果）、ready（有可顯示的快照）、empty（回空或沒有成交價與一檔）、
//       unavailable（UsHistoryUnavailable：這個 sidecar 沒有美股快照，黏著）、error（其他失敗）。

import { useCallback, useEffect, useRef, useState } from 'react';
import { isNewerSnapshot, usSnapshotHasData } from '../../hooks/use-us-snapshot';
import { useUsMarketClock } from '../../hooks/use-us-market-clock';
import { contractLinkKey } from '../../lib/contract-key';
import { confirmEmpty, quotaMessage, useReloadAfterQuotaReset } from '../../lib/quote-quota';
import type { ContractInfo } from '../../lib/types/contract';
import { fetchUsSnapshotShared, isUsHistoryUnavailable, type UsSnapshot } from '../../lib/us/us-history';
import { noteUsReference } from '../../lib/us/us-quotes';

export type MobileUsSnapshotStatus = 'loading' | 'ready' | 'empty' | 'unavailable' | 'error';

export interface MobileUsSnapshot {
    row: UsSnapshot | null;
    status: MobileUsSnapshotStatus;
    retry: () => void;
}

/** 時段界線後再抓一次的間隔 */
export const US_SNAPSHOT_BOUNDARY_RETRY_MS = 30_000;

interface State {
    key: string;
    row: UsSnapshot | null;
    status: MobileUsSnapshotStatus;
    /** 流量造成的空結果：說明文字 */
    quota?: string | null;
}

export function useMobileUsSnapshot(contract: (Pick<ContractInfo, 'code' | 'exchange'> & Partial<Pick<ContractInfo, 'security_type'>>) | undefined, enabled: boolean, refreshKey: number): MobileUsSnapshot {
    // 指數和同代碼個股（COMP）是兩檔：商品鍵帶型別段
    const linkKey = contract ? contractLinkKey({ ...contract, region: 'US' }) : '';
    const key = contract ? `${contract.exchange}:${linkKey}` : '';
    const clock = useUsMarketClock();
    const phase = `${clock.date}:${clock.phase}`;
    const [nonce, setNonce] = useState(0);
    const [state, setState] = useState<State | null>(null);
    const contractRef = useRef(contract);
    contractRef.current = contract;
    /** 上一次 effect 的依賴（判斷這次是否要強制重抓） */
    const lastRef = useRef<{ key: string; phase: string; refresh: number; nonce: number } | null>(null);

    useEffect(() => {
        const c = contractRef.current;
        if (!enabled || !c || !key) return;
        const prev = lastRef.current;
        const sameKey = prev?.key === key;
        // 同一檔且有依賴改變（時段界線、回前景、重試）才強制；StrictMode 重跑（依賴相同）不強制
        const changed = sameKey && (prev.phase !== phase || prev.refresh !== refreshKey || prev.nonce !== nonce);
        const boundary = sameKey && prev.phase !== phase;
        lastRef.current = { key, phase, refresh: refreshKey, nonce };
        if (!sameKey) setState({ key, row: null, status: 'loading' });
        let cancelled = false;
        const load = (force: boolean) => confirmEmpty(fetchUsSnapshotShared(c, Date.now(), { force }), row => !row)
            .then(row => {
                if (row?.tradeDate) noteUsReference(linkKey, row.tradeDate, row.reference);
                if (cancelled) return;
                const ok = !!row && usSnapshotHasData(row);
                setState(cur => {
                    const mine = cur?.key === key ? cur : null;
                    if (ok) {
                        // 晚回來的舊快照不蓋掉較新的那筆
                        if (mine?.row && !isNewerSnapshot(row!, mine.row)) return { ...mine, status: 'ready', quota: null };
                        return { key, row: row!, status: 'ready' };
                    }
                    return mine?.row ? { ...mine, quota: null } : { key, row: null, status: 'empty' };
                });
            })
            .catch((e: unknown) => {
                if (cancelled) return;
                setState(cur => {
                    const mine = cur?.key === key ? cur : null;
                    // 已有快照：背景重抓失敗維持原本的顯示；流量用完仍要記下，恢復後才會重查
                    if (mine?.row) return { ...mine, quota: quotaMessage(e) };
                    return { key, row: null, status: isUsHistoryUnavailable(e) ? 'unavailable' : 'error', quota: quotaMessage(e) };
                });
            });
        void load(changed);
        const again = boundary ? setTimeout(() => void load(true), US_SNAPSHOT_BOUNDARY_RETRY_MS) : undefined;
        return () => {
            cancelled = true;
            if (again !== undefined) clearTimeout(again);
        };
    }, [key, enabled, phase, refreshKey, nonce]);

    const retry = useCallback(() => setNonce(n => n + 1), []);
    const mine = state && state.key === key ? state : null;
    useReloadAfterQuotaReset(mine?.quota, retry);
    return { row: mine?.row ?? null, status: mine?.status ?? 'loading', retry };
}
