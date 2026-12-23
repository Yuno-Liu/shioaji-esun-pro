// src/mobile/components/cond/cond-watch.ts — 背景讀條件單狀態，把待處理筆數發布給首屏（延遲載入，app.tsx 閒置時啟動一次）
//
// 間隔、隱藏停止、沒有部署時不重試都由 src/cond/client/store 決定。

import { getCondSnapshot, startCondPolling, subscribeCond } from '../../../cond/client/store';
import { isEnded } from './cond-text';
import { publishCondLink } from './cond-link';

let stop: (() => void) | null = null;

function publish(): void {
    const s = getCondSnapshot();
    const counts: Record<string, number> = {};
    for (const v of s.plans ?? []) {
        if (!isEnded(v.plan.status)) counts[v.plan.contract.code] = (counts[v.plan.contract.code] ?? 0) + 1;
    }
    const unknown = s.connection === 'unreachable' || s.connection === 'rejected';
    publishCondLink({ attention: unknown ? 0 : s.status?.attention ?? 0, unknown, counts });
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
