// src/mobile/components/cond/cond-outcome.ts — 伺服器回傳的條件 → 這次操作的實際結果（純函式）
//
// 請求成功只代表伺服器收到，不代表已送單或已在監看；一律看回傳的 status、reason 與委託再下結論。

import type { CondSnapshot } from '../../../cond/client/store';
import type { CancelIntent, Plan, PlanView, SendIntent } from '../../../cond/core/model';
import type { ActionNote } from './cond-action';
import { isEnded, planStatusText, reasonText } from './cond-text';
import { engineReady, isUnknown } from './engine-view';

const withReason = (text: string, plan: Pick<Plan, 'reason'>) => `${text}${plan.reason ? `：${reasonText(plan.reason)}` : ''}`;

/** 沒有在監看的說明；確實在監看時回 null */
export function notWatchingText(plan: Plan, ready: boolean): string | null {
    switch (plan.status) {
        case 'armed': return ready ? null : '伺服器尚未就緒，還沒有開始；就緒後會自動開始';
        case 'paused': return withReason('目前暫停', plan);
        case 'held': return withReason('暫時無法監看', plan);
        case 'needsConfirm': return withReason('需要你確認', plan);
        default: return withReason(planStatusText(plan), plan);
    }
}

export function resumeNote(plan: Plan, ready: boolean): ActionNote {
    const why = notWatchingText(plan, ready);
    if (why === null) return { tone: 'info', text: '已恢復監看' };
    return { tone: 'warn', text: plan.status === 'armed' || plan.status === 'held' ? `已恢復，但${why}` : plan.status === 'paused' ? withReason('仍是暫停', plan) : why };
}

/** 全部恢復之後：依重新讀到的清單說明 */
export function resumeAllNote(s: CondSnapshot): ActionNote {
    if (isUnknown(s)) return { tone: 'warn', text: '伺服器已收到恢復，但目前讀不到狀態，不知道有沒有在監看。' };
    if (s.status!.pausedAll.on) return { tone: 'warn', text: '目前仍是全部暫停，請再試一次。' };
    if (!engineReady(s.status)) return { tone: 'warn', text: '已恢復全部，但伺服器尚未就緒，還沒有在監看。' };
    const open = (s.plans ?? []).filter(v => !isEnded(v.plan.status) && v.plan.status !== 'draft');
    const watching = open.filter(v => v.plan.status === 'armed').length;
    const other = open.length - watching;
    return { tone: other > 0 ? 'warn' : 'info', text: `已恢復全部，監看中 ${watching} 個${other > 0 ? `；另有 ${other} 個沒有在監看，原因列在下面` : ''}。` };
}

const failedDispatch = (i: SendIntent) => i.dispatch === 'refused' || i.dispatch === 'notSent' || i.dispatch === 'closedNotSent';

/** 確認送出的結果；before 是確認之前就有的委託 */
export function confirmNote(view: PlanView, before: ReadonlySet<string>, shadow: boolean): ActionNote {
    const { plan } = view;
    const fresh = view.intents.filter(i => !before.has(i.key));
    if (fresh.some(i => i.dispatch === 'unknown')) return { tone: 'warn', text: reasonText('unknownOutcome'), orders: true };
    if ((fresh.length > 0 && fresh.every(i => i.dispatch === 'shadow')) || (plan.status === 'done' && plan.result === 'shadow')) {
        return { tone: 'info', text: '已記錄，沒有送單（測試中）' };
    }
    if (fresh.length > 0 && fresh.every(failedDispatch)) {
        const i = fresh[0]!;
        const why = i.error?.message ?? (plan.reason ? reasonText(plan.reason) : '');
        return { tone: 'danger', text: i.dispatch === 'refused' ? `沒有成立：券商拒絕${why ? `，${why}` : ''}` : `沒有送出${why ? `：${why}` : ''}` };
    }
    if (fresh.some(i => i.dispatch === 'accepted')) return { tone: 'info', text: '已送出，成交結果看下方的委託', orders: true };
    if (plan.status === 'firing' || (plan.status === 'done' && plan.result !== 'refused' && plan.result !== 'notSent')) {
        return { tone: 'info', text: shadow ? '已確認，正在記錄（測試中，不會送單）' : '已確認，正在送出' };
    }
    return { tone: 'danger', text: `沒有送出：${plan.reason ? reasonText(plan.reason) : planStatusText(plan)}` };
}

/** 這筆委託最近一次刪單 */
export const lastCancel = (cancels: readonly CancelIntent[], intentKey: string): CancelIntent | null =>
    cancels.filter(c => c.intentKey === intentKey).reduce<CancelIntent | null>((a, c) => (a && a.at > c.at ? a : c), null);

/** 還在等結果：不可再刪一次 */
export const cancelPending = (c: CancelIntent | null): boolean => !!c && (c.status === 'prepared' || c.status === 'dispatchStarted' || c.status === 'accepted');

export function cancelText(c: CancelIntent): string {
    switch (c.status) {
        case 'prepared':
        case 'dispatchStarted': return '刪單送出中';
        case 'accepted': return '刪單已送出，等待確認';
        case 'refused': return '刪單被拒絕，委託還在';
        case 'notSent': return '刪單沒有送出，委託還在';
        case 'unknown': return '刪單結果不明，請到委託頁核對';
        case 'confirmed': return '已刪單';
    }
}
export function cancelNote(view: PlanView, intentKey: string): ActionNote {
    const c = lastCancel(view.cancels, intentKey);
    if (!c) return { tone: 'warn', text: '還沒有刪單結果，請看下方的委託' };
    return { tone: c.status === 'refused' || c.status === 'notSent' ? 'danger' : c.status === 'unknown' ? 'warn' : 'info', text: cancelText(c), orders: c.status === 'unknown' };
}
