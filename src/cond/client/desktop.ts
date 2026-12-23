// src/cond/client/desktop.ts — fork：桌面網頁的條件單並存（src/main.tsx 呼叫一次）。
//
// 每個視窗：鎖單時暫停伺服器條件單。執行停損停利的主視窗：另外上報摘要、續租、釘住引擎監看的行情。
// 原生桌面 App（Tauri）沒有同源的 /cond/，整個不啟動。

import { isMainWindow } from '../../lib/main-window-commands';
import { isTauri } from '../../lib/runtime';
import { notify } from '../../lib/trade';
import { onBecomeExecutor } from '../../lib/trigger-engine';
import { currentExitDigest } from './exit-digest';
import { startPinQuotes } from './pin-quotes';
import { leaseChanged, startLease, startLockPause } from './risk-lease';

export const DIGEST_CHECK_MS = 1_000;
/** 彈出視窗等主視窗先送，主視窗不在時才自己送 */
const POPOUT_PAUSE_DELAY_MS = 1_500;

export const lockNotice = (kind: 'info' | 'err', body: string): void => notify({ kind, title: '風控鎖單', body });

export function startCondDesktop(): void {
    if (isTauri) return;
    startLockPause({ notice: lockNotice, ...(isMainWindow() ? {} : { delayMs: POPOUT_PAUSE_DELAY_MS }) });
    // 只在執行視窗：其他分頁的副本可能過期，不可上報
    onBecomeExecutor(() => {
        startPinQuotes();
        // 等同一輪的其他接手工作（括號單載入）做完，第一份摘要才完整
        setTimeout(() => {
            startLease({ role: 'desktop', label: '桌面網頁', exits: currentExitDigest });
            setInterval(leaseChanged, DIGEST_CHECK_MS);
        }, 0);
    });
}
