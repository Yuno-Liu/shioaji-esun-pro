// src/cond/client/exit-guard.ts — fork：伺服器已有同一部位的出場條件時，不建立瀏覽器的停損停利。
//
// 接點：src/lib/trigger-engine.ts 的指令匯流排 handle（所有視窗的觸價單指令進入執行視窗的唯一入口）。
// 清單取自最近一次 leases 回應（engine-link）。
// - 只有清單新鮮，而且同一環境、帳戶、商品、方向、信用別的部位確實在引擎清單中才擋。
// - 其他情況一律放行：沒有部署、連不到、清單逾時、安全模式、無法確定是不是同一部位。引擎停止時瀏覽器是唯一的保護，不可擋。
//   兩邊萬一重複，引擎會依這個瀏覽器上報的摘要（exit-digest）暫停自己那一邊並列入「需要你處理」。
// - 刪除、暫停、減量、待確認的保留與取消：不檢查。
// - 括號單在進場單送出之後才登記，擋下會讓新部位沒有保護，所以只列入摘要（exit-digest）。

import type { NewTrigger, TriggerOrder, TriggerPatch } from '../../lib/trigger-engine';
import { LEASE_TTL_MS } from '../core/model';
import { engineListAge, getEngineList, requestEngineRefresh } from './engine-link';
import { samePosition, triggerExit } from './exit-shape';

/** trigger-engine 的 Command（沒有匯出）：只列這裡會讀的欄位 */
export interface GuardCommand {
    op: string;
    trigger?: NewTrigger;
    triggers?: readonly NewTrigger[];
    id?: string;
    ids?: readonly string[];
    action?: string;
    choice?: string;
    patch?: TriggerPatch;
    patches?: readonly { id: string; patch: TriggerPatch }[];
}

/** 會檢查的指令與不檢查的指令；測試比對 trigger-engine 的指令清單，上游新增指令時會失敗 */
export const CHECKED_OPS = ['add', 'add-group', 'add-chart-exit', 'modify', 'modify-group', 'resume', 'group', 'resolve-pending'] as const;
export const UNCHECKED_OPS = ['remove', 'pause', 'ack-exit', 'publish-prices'] as const;

/** 清單超過這麼久沒有更新，就不能說引擎還在保護（續租每 30 秒；背景分頁的計時器可能慢到 1 分鐘） */
export const ENGINE_LIST_MAX_AGE_MS = LEASE_TTL_MS;

type Subject = NewTrigger | TriggerOrder;

const reducesOnly = (t: TriggerOrder, p: TriggerPatch): boolean =>
    p.quantity !== undefined && p.quantity <= t.quantity && p.price === undefined && p.send === undefined && p.validity === undefined;

function subjectsOf(cmd: GuardCommand, triggers: readonly TriggerOrder[]): Subject[] {
    const byId = (id: string | undefined) => triggers.filter(t => t.id === id);
    const known = (n: NewTrigger) => !!n.requestId && triggers.some(t => t.requestId === n.requestId); // 重送的同一個指令
    // 已暫停的修改後仍是暫停，恢復時才檢查
    const modified = (id: string, patch: TriggerPatch): Subject[] => byId(id)
        .filter(t => !t.paused && !reducesOnly(t, patch));
    switch (cmd.op) {
        case 'add':
        case 'add-chart-exit':
            return cmd.trigger && !known(cmd.trigger) ? [cmd.trigger] : [];
        case 'add-group':
            return (cmd.triggers ?? []).filter(n => !known(n));
        case 'modify':
            return cmd.id && cmd.patch ? modified(cmd.id, cmd.patch) : [];
        case 'modify-group':
            return (cmd.patches ?? []).flatMap(p => modified(p.id, p.patch));
        case 'resume':
            return byId(cmd.id);
        case 'group':
            return cmd.action === 'resume' ? (cmd.ids ?? []).flatMap(byId) : [];
        case 'resolve-pending':
            return cmd.choice === 'send' ? byId(cmd.id) : [];
        default:
            return [];
    }
}

/** 引擎確實有同一部位的出場條件時丟出給使用者看的原因；指令因此不執行 */
export function assertNoServerExit(cmd: GuardCommand, triggers: readonly TriggerOrder[]): void {
    const list = getEngineList();
    if (!list) return;
    const exits = subjectsOf(cmd, triggers).flatMap(t => triggerExit(t) ?? []);
    if (!exits.length) return;
    if (list.failed || engineListAge() > ENGINE_LIST_MAX_AGE_MS) {
        requestEngineRefresh();
        return;
    }
    if (list.safeMode) return;
    const taken = list.engineExits.find(p => exits.some(e => samePosition(e, p)));
    if (!taken) return;
    const position = `伺服器條件單已有 ${taken.code} 這個部位的${taken.exitSide === 'Sell' ? '賣出' : '買進'}出場條件`;
    const guard = list.pausedAll
        ? '但伺服器目前全部暫停中，這個部位現在沒有保護'
        : '這個部位目前由伺服器條件單保護';
    const next = `要改用這裡的停損停利，請先在手機版「條件單」取消那一筆${list.pausedAll ? '；要用伺服器的，請在那裡按「恢復全部」' : ''}`;
    throw new Error(cmd.op === 'resolve-pending'
        ? `沒有送出：${position}，${guard}。${next}`
        : `${position}，為避免重複出場，沒有執行；${guard}。${next}`);
}
