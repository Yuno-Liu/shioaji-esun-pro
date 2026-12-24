// src/mobile/hooks/use-live-snapshot.ts — 沒有可用的成交時，給下單面板與條件單「現在的」市場快照
//
// 快取裡的快照（自選清單、其他頁面讀的）可能是幾分鐘前的，不能當現在的價。這裡的快照一定是「這一段成交訂閱開始之後」才讀的：
// 之後有新的成交就會收到，沒收到就表示快照還是現在的價。訂閱中斷過（lib/book-continuity 的 tradeFeedEpoch 換值）就重讀一次，
// 沒中斷就不重讀，再開面板也直接用。讀不到就沒有快照：等新的成交，或由使用者自己輸入價格；重新開啟面板或重新連線會再讀。
// 最多當作「還在等」SNAPSHOT_WAIT_MS（訂閱或請求卡住時不能一直擋著）；之後才到的照樣給。

import { useEffect, useState, useSyncExternalStore } from 'react';
import { subscribeFeeds, tradeFeedEpoch } from '../../lib/book-continuity';
import { matchesSnapshot } from '../../lib/display-book';
import { fetchSnapshots } from '../../lib/shioaji';
import { getStreamStatus, subscribeStatusStore } from '../../lib/stream';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';

/** 每檔只留最近一份；key 不同（訂閱中斷過、又開盤了）就不能再用 */
const answers = new Map<string, { key: string; snapshot: Snapshot }>();
/** 還在讀的：同一檔、同一段訂閱只讀一次（委託頁同一檔可能有好幾筆）。卡住超過 SNAPSHOT_WAIT_MS 的不再共用，之後開的面板會重讀 */
const reading = new Map<string, Promise<Snapshot>>();

export const SNAPSHOT_WAIT_MS = 5_000;

function readOnce(contract: ContractInfo, id: string): Promise<Snapshot> {
    let request = reading.get(id);
    if (!request) {
        const release = () => { if (reading.get(id) === mine) reading.delete(id); };
        const timer = setTimeout(release, SNAPSHOT_WAIT_MS);
        const mine = fetchSnapshots([contract]).then(list => {
            const found = list.find(s => matchesSnapshot(s, contract.code, contract.target_code));
            if (!found) throw new Error('沒有快照');
            return found;
        }).finally(() => { clearTimeout(timer); release(); });
        reading.set(id, request = mine);
    }
    return request;
}

/**
 * needed：手上沒有可用的成交。since：這個時刻（開盤）過後要重讀。
 * loading：還在等訂閱或快照（讀不到、或等超過 SNAPSHOT_WAIT_MS 時是 false）
 */
export function useLiveSnapshot(contract: ContractInfo | undefined, needed: boolean, since = 0): { snapshot: Snapshot | undefined; loading: boolean } {
    const code = contract ? contract.target_code || contract.code : '';
    const epoch = useSyncExternalStore(subscribeFeeds, () => tradeFeedEpoch(code));
    const live = useSyncExternalStore(subscribeStatusStore, getStreamStatus) === 'live';
    const key = epoch === null ? null : `${epoch}|${since}`;
    const [failed, setFailed] = useState<string | null>(null);
    const [, rerender] = useState<Snapshot>();
    const answer = answers.get(code);
    const snapshot = answer && answer.key === key ? answer.snapshot : undefined;
    const fetching = needed && live && key !== null && !snapshot;
    useEffect(() => {
        if (!fetching || !contract) return;
        let active = true;
        readOnce(contract, `${code}|${key}`).then(found => {
            if (!active) return; // 訂閱又中斷過或面板關了：不蓋掉後來讀的
            // 卡住的舊請求晚到時，已有後來重讀的：用後來的
            if (answers.get(code)?.key !== key) answers.set(code, { key, snapshot: found });
            rerender(found);
        }).catch(() => { if (active) setFailed(`${code}|${key}`); });
        return () => { active = false; };
    }, [fetching, key, code]); // eslint-disable-line react-hooks/exhaustive-deps
    const waiting = needed && !snapshot && failed !== `${code}|${key}`;
    const [late, setLate] = useState(false);
    useEffect(() => {
        setLate(false);
        if (!waiting) return;
        const timer = setTimeout(() => setLate(true), SNAPSHOT_WAIT_MS);
        return () => clearTimeout(timer);
    }, [waiting, code]);
    return { snapshot, loading: waiting && !late };
}
