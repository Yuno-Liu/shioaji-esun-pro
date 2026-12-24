// src/mobile/components/cond/cond-link.ts — 條件單在首屏的唯一接點：要不要顯示入口、待處理數字、開啟建立面板的請求
//
// 首屏與交易、持倉頁只匯入這個小檔；輪詢（src/cond/client/store）、清單、建立面板都是延遲載入。
// - useCondVisible()：這個瀏覽器最近連上過條件單伺服器才為 true。沒有部署時整個入口不顯示，現有畫面不變。
// - useCondLink()：由延遲載入的 cond-watch.ts 發布；連不到時 unknown 為 true，不可沿用舊數字當成現況。
//   有未結束的條件但目前沒有在監看（連不到、安全模式、尚未就緒）時 unwatched 為 true，分頁列據此加標記。
// - openCondWizard()：開建立面板（app.tsx 根層延遲掛載）。只開面板，送出要在面板內預覽並滑動確認。

import { useSyncExternalStore } from 'react';
import { engineSeen, hasKnownOpenPlans, subscribeEngineLink } from '../../../cond/client/engine-link';
import type { ContractRef, PlanView } from '../../../cond/core/model';
import type { ContractInfo } from '../../../lib/types/contract';

export interface CondLink {
    /** 需要使用者處理的筆數 */
    attention: number;
    /** 最近一次讀取失敗：數字不是現況 */
    unknown: boolean;
    /** 有還沒結束的條件，但伺服器連不到、在安全模式或尚未就緒：可能沒有在監看 */
    unwatched?: boolean;
    /** 還沒結束的條件單筆數（依下單商品代碼） */
    counts: Readonly<Record<string, CondCount>>;
}
/** watching：確實在監看；other：暫停、無法監看、等你確認、已觸發 */
export interface CondCount { watching: number; other: number }

export interface CondWizardRequest {
    contract?: ContractRef | null;
    purpose?: 'entry' | 'exit' | 'flatten' | 'custom';
    /** 持倉帶入：帳戶 key（src/cond/client/account-key 的 condAccountKey） */
    accountKey?: string;
    /** 不能設定的原因：面板只顯示說明 */
    problem?: string | null;
    /** 修改既有的條件：啟用後取代它 */
    edit?: PlanView;
}

/** 合約 → 條件單的商品格式 */
export const contractRefOf = (c: Pick<ContractInfo, 'security_type' | 'exchange' | 'code' | 'target_code' | 'name'>): ContractRef =>
    ({ securityType: c.security_type as ContractRef['securityType'], exchange: c.exchange ?? '', code: c.code, targetCode: c.target_code, name: c.name });

const NONE: CondLink = { attention: 0, unknown: false, counts: {} };
let link: CondLink = NONE;
let request: (CondWizardRequest & { id: number }) | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

export function subscribeCondLink(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
function emit(): void {
    for (const l of [...listeners]) l();
}

const seen = () => engineSeen();
export function useCondVisible(): boolean {
    return useSyncExternalStore(subscribeEngineLink, seen, seen);
}

export function publishCondLink(next: CondLink): void {
    const codes = Object.keys(next.counts);
    if (next.attention === link.attention && next.unknown === link.unknown && !next.unwatched === !link.unwatched && codes.length === Object.keys(link.counts).length
        && codes.every(c => next.counts[c]!.watching === link.counts[c]?.watching && next.counts[c]!.other === link.counts[c]?.other)) return;
    link = next;
    emit();
}
/** 背景讀取的模組載入失敗：什麼都不知道，不可看起來像一切正常 */
export function publishCondWatchFailed(): void {
    publishCondLink({ attention: 0, unknown: true, unwatched: hasKnownOpenPlans(), counts: {} });
}
const getLink = () => link;
export function useCondLink(): CondLink {
    return useSyncExternalStore(subscribeCondLink, getLink, getLink);
}

export function openCondWizard(req: CondWizardRequest = {}): void {
    request = { ...req, id: nextId++ };
    emit();
}
export function closeCondWizard(): void {
    if (!request) return;
    request = null;
    emit();
}
export const getCondWizardRequest = () => request;
export function useCondWizardRequest() {
    return useSyncExternalStore(subscribeCondLink, getCondWizardRequest, getCondWizardRequest);
}

/** 只給測試用 */
export function resetCondLinkForTest(): void {
    link = NONE;
    request = null;
    listeners.clear();
}
