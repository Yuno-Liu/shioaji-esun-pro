// src/mobile/lib/reconnect-refresh.ts — 重新連線後先讀委託與持倉，再重讀商品資料
//
// 重新連線時 lib 會通知重讀所有用過的商品（自選 50 檔就是 50 次以上的請求），和委託、持倉搶同一條行動網路。
// 前景中斷線再連上時 ResumeGate 不同步；lib 要等 /info 回來、知道伺服器模式後才開始讀，所以模式未知也算還沒讀。
// 手機改成等 ResumeGate 的同步與 lib 進行中的讀取結束後才通知；最多等 MAX_WAIT_MS，之後照常重讀，不會漏掉。

import { knownServerInfo, subscribeServerInfo } from '../../lib/server-info-store';
import { setReconnectRefreshWait } from '../../lib/stream';
import { getTradingState, subscribeTradingState } from '../../lib/trading-state';
import { getResumeGate, subscribeResumeGate } from './resume-gate-runtime';

/** 連上（或得知伺服器模式）後，ResumeGate 與 lib 要一點時間才開始讀 */
export const READS_START_MS = 300;
/** 實機上委託與持倉約 10 秒讀完；更久就不再等 */
export const MAX_WAIT_MS = 15_000;

/** 委託與持倉讀完（或等了 MAX_WAIT_MS）就 resolve；絕不 reject */
export function tradingReadsDone(): Promise<void> {
    return new Promise(resolve => {
        const offs: Array<() => void> = [];
        const done = () => {
            clearTimeout(limit);
            offs.forEach(off => off());
            resolve();
        };
        let start: ReturnType<typeof setTimeout> | undefined;
        /** 讀取該開始了：之後 loading 為否才算讀完 */
        let started = false;
        const check = () => {
            if (typeof knownServerInfo()?.simulation !== 'boolean') {
                clearTimeout(start);
                start = undefined;
                started = false;
                return;
            }
            if (!started) {
                start ??= setTimeout(() => { started = true; check(); }, READS_START_MS);
                return;
            }
            if (getResumeGate().state !== 'resyncing' && !getTradingState().loading) done();
        };
        const limit = setTimeout(done, MAX_WAIT_MS);
        offs.push(() => clearTimeout(start), subscribeServerInfo(check), subscribeResumeGate(check), subscribeTradingState(check));
        check();
    });
}

export function startReconnectRefresh(): void {
    setReconnectRefreshWait(tradingReadsDone);
}
