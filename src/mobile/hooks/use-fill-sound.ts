// src/mobile/hooks/use-fill-sound.ts — 成交與委託失敗的回饋：音效＋（選配）震動（規格 §2.1、§5.5、Phase 2）
//
// 比照桌面 src/components/event-toasts.tsx:61：onOrderEvent 的報告經 describeOrderReport 判定為成交（deal）或被拒、失敗（err）時播放，兩者的聲音與震動不同。
// 一般委託回報不出聲，避免過度打擾。頁面隱藏時兩者都不觸發。
// 委託在送出的回應裡就被券商拒絕時可能沒有回報，由送單流程呼叫 rejectionFeedback()；同一筆的回報與回應只響一次。
// 送出前的檢查（數量、價格不對等）不是券商拒絕，不出聲。
// 掛在 MobileShell（secure context 才掛）；音效開關沿用 sounds.ts，震動開關在 lib/mobile-device-settings。
// 成交震動只由這裡觸發（toast-host 已不再自行震動），所以帳戶頁的震動開關可以完全關掉震動。

import { useEffect } from 'react';
import { describeOrderReport, type OrderEventReport } from '../../lib/order-report';
import { onOrderEvent } from '../../lib/stream';
import { brokerRejection } from '../lib/errors';
import { armFillAudioUnlock, playFillSound, playOrderFailureSound } from '../lib/fill-audio';
import { vibrateOnFill, vibrateOnOrderFailure } from '../lib/mobile-device-settings';

function pageVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** 沒有委託編號可比對時，同商品的回報與回應相隔這麼久以內視為同一筆 */
export const SAME_REJECTION_MS = 10_000;
interface Rejection { from: 'answer' | 'report'; id: string; code: string; at: number }
/** 已經響過的拒單，最多留 20 筆 */
let rejections: Rejection[] = [];

/** 這筆拒單已經響過（回應與回報誰先到都一樣）；沒有就記下來 */
function alreadyPlayed(from: Rejection['from'], id: string, code: string): boolean {
    const at = Date.now();
    const same = rejections.find(r => (r.id && id ? r.id === id : r.from !== from && r.code === code && at - r.at <= SAME_REJECTION_MS));
    if (!same) rejections = [...rejections, { from, id, code, at }].slice(-20);
    else if (!(same.id && id)) rejections = rejections.filter(r => r !== same); // 沒有編號：一個回應只抵一筆回報
    return !!same;
}

const failureCue = () => ({ sound: playOrderFailureSound(), vibrate: vibrateOnOrderFailure() });

/** 送單流程的錯誤是券商拒單時，和被拒的回報用同一組回饋 */
export function rejectionFeedback(err: unknown, contract: { code: string; target_code?: string | null }): void {
    const rejected = brokerRejection(err);
    if (!rejected || !pageVisible() || alreadyPlayed('answer', rejected.orderId ?? '', contract.target_code || contract.code)) return;
    failureCue();
}

/** 單一回報的回饋：成交或失敗，且頁面可見 → 音效（開關由 sounds.ts 決定）＋震動（開關由本裝置設定決定） */
export function fillFeedback(ev: OrderEventReport): { sound: boolean; vibrate: boolean } {
    const { kind } = describeOrderReport(ev);
    if (!pageVisible() || (kind !== 'deal' && kind !== 'err')) return { sound: false, vibrate: false };
    if (kind === 'deal') return { sound: playFillSound(), vibrate: vibrateOnFill() };
    // 只有新單的拒絕會和送出的回應重複；改單、刪單失敗照常
    if (ev.kind === 'order' && ev.opType === 'New' && alreadyPlayed('report', ev.id, ev.code)) return { sound: false, vibrate: false };
    return failureCue();
}

/** 測試用 */
export function resetRejectionsForTest(): void {
    rejections = [];
}

export function useFillSound(): void {
    useEffect(() => {
        const disarm = armFillAudioUnlock();
        const off = onOrderEvent((ev) => { fillFeedback(ev); });
        return () => {
            off();
            disarm();
        };
    }, []);
}
