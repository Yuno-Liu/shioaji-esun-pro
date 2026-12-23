// src/cond/client/mobile.ts — fork：手機的條件單並存（src/mobile/start.ts 在 secure context 呼叫一次）。
//
// 留在首屏（不延遲載入）：鎖單時要能立即暫停伺服器條件單。不可匯入 exit-digest、store 或 trigger-engine。

import { notify } from '../../lib/trade';
import { startPinQuotes } from './pin-quotes';
import { startLease, startLockPause } from './risk-lease';

export function startCondMobile(): void {
    startLockPause({ notice: (kind, body) => notify({ kind, title: '風控鎖單', body }) });
    startPinQuotes();
    // 手機不載入觸價引擎：exits 為 null 表示看不到，不是沒有
    startLease({ role: 'mobile', label: '手機網頁', exits: () => null });
}
