// src/mobile/components/cond/cond-watch.ts — 背景讀條件單狀態，把待處理筆數發布給首屏（延遲載入，app.tsx 閒置時啟動一次）
//
// 間隔、隱藏停止、沒有部署時不重試都由 src/cond/client/store 決定。

import { hasKnownOpenPlans, noteOpenPlans } from '../../../cond/client/engine-link';
import { getCondSnapshot, hasOpenPlans, startCondPolling, subscribeCond } from '../../../cond/client/store';
import { isEnded } from './cond-text';
import { publishCondLink, type CondCount } from './cond-link';
import { engineReady } from './engine-view';

let stop: (() => void) | null = null;

function publish(): void {
    const s = getCondSnapshot();
    // 第一次讀取完成前不發布：先前若是「狀態未知」，不可先變回正常再變回未知
    if (s.connection === 'idle' || s.connection === 'loading') return;
    const counts: Record<string, CondCount> = {};
    const ready = engineReady(s.status);
    let openUntil: number | null = null;
    for (const { plan } of s.plans ?? []) {
        if (isEnded(plan.status)) continue;
        openUntil = Math.max(openUntil ?? 0, plan.validity.endAt);
        const c = counts[plan.contract.code] ??= { watching: 0, other: 0 };
        if (ready && plan.status === 'armed') c.watching += 1;
        else c.other += 1;
    }
    const unknown = s.connection === 'unreachable' || s.connection === 'rejected';
    if (!unknown && s.plans) noteOpenPlans(openUntil);
    // 這次開啟還沒讀到過清單時，看上次記下的
    const open = s.plans ? hasOpenPlans(s) : hasKnownOpenPlans();
    publishCondLink({ attention: unknown ? 0 : s.status?.attention ?? 0, unknown, unwatched: open && (unknown || !ready), counts });
}

/** 冪等：重複呼叫只有一份輪詢 */
export function startCondWatch(): () => void {
    if (stop) return stop;
    const unsubscribe = subscribeCond(publish);
    const stopPolling = startCondPolling('background');
    publish();
    stop = () => {
        stop = null;
        unsubscribe();
        stopPolling();
    };
    return stop;
}
