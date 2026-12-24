// src/mobile/lib/order-notice-claim.ts — 委託回報的通知改由別處說明時，原本那一則不再出現
//
// 平倉被拒（lib/close-refusal.ts）要先重讀持倉再說明，這時一般的「委託失敗」就不跳，也不列在通知中心與未讀數。
// 和 close-refusal 分開：通知、通知中心與狀態列只用這個檔，不必帶入交易狀態。

import type { OrderEventReport } from '../../lib/order-report';
import type { LoggedNotice } from '../../lib/trade';

/** 回傳 true＝由對方說明（或先保留）；保留後發現不是，會呼叫 show 顯示原本的通知 */
export type OrderNoticeClaim = (ev: OrderEventReport, show: () => void) => boolean;
let claim: OrderNoticeClaim | null = null;
export function setOrderNoticeClaim(next: OrderNoticeClaim | null): void { claim = next; }
export const claimOrderNotice: OrderNoticeClaim = (ev, show) => claim?.(ev, show) ?? false;

/** 同一則回報寫進通知紀錄的時間和這裡最多差多久 */
const SAME_NOTICE_MS = 5_000;
let replaced: { title: string; body: string; at: number }[] = [];
/** 通知紀錄裡的這一則已由另一則說明 */
export function replaceNotice(title: string, body: string, at: number): void {
    replaced = [...replaced.slice(-49), { title, body, at }];
}
/** 通知中心與未讀數要顯示的紀錄 */
export function shownNotices(log: readonly LoggedNotice[]): readonly LoggedNotice[] {
    if (replaced.length === 0) return log;
    return log.filter(n => !replaced.some(r => r.title === n.title && r.body === n.body && Math.abs(r.at - n.ts) <= SAME_NOTICE_MS));
}
export function resetOrderNoticeClaimForTest(): void { claim = null; replaced = []; }
