// src/mobile/lib/broker-recovery.ts — 歷史查詢失敗是不是券商連線造成的（圖表、迷你走勢共用）
//
// 重抓交給上游 lib/chart-history-recovery：看到伺服器回報恢復才各重抓一次、彼此錯開，
// 再失敗就等下一次斷線恢復。它只認得「連線還沒接上」的錯誤；這裡補上逾時、伺服器錯誤：
// 失敗當下問一次 /health（不花查詢流量，同時失敗的共用一次），還沒恢復才算。
// 伺服器正常、只是這一次失敗的不自動重抓（可能剛好花了流量），留給使用者按「重新載入」。

import { isSessionDownError } from '../../lib/chart-history-recovery';
import { EmptyAnswerError } from '../../lib/quote-quota';
import { serverHealthReady } from '../../lib/server-health';
import { fetchHealth } from '../../lib/shioaji';
import { isUsHistoryUnavailable } from '../../lib/us/us-history';

/** 交給 reloadAfterRecovery：已確認是券商連線造成的 */
export const BROKER_DOWN = new Error('SessionNotEstablished');
const HEALTH_TIMEOUT_MS = 5_000;
/** 這段時間內的失敗共用同一次 /health */
export const HEALTH_SHARE_MS = 2_000;

let shared: { at: number; ready: Promise<boolean> } | null = null;

async function askReady(): Promise<boolean> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), HEALTH_TIMEOUT_MS);
    try {
        return serverHealthReady(await fetchHealth({ signal: abort.signal }));
    } catch {
        return false; // 連不上也算還沒恢復
    } finally {
        clearTimeout(timer);
    }
}

export function failedByBroker(error: unknown): Promise<boolean> {
    if (isSessionDownError(error)) return Promise.resolve(true);
    const text = error instanceof Error ? error.message : String(error);
    // 流量用完有自己的等待；4xx 是參數或權限，恢復後也一樣
    if (error instanceof EmptyAnswerError || isUsHistoryUnavailable(error) || /^4\d\d( |$)/.test(text)) return Promise.resolve(false);
    if (!shared || Math.abs(Date.now() - shared.at) >= HEALTH_SHARE_MS) shared = { at: Date.now(), ready: askReady() };
    return shared.ready.then(ready => !ready);
}

/** 測試用 */
export function resetBrokerRecoveryForTest(): void {
    shared = null;
}
