// src/cond/client/exit-guard.ts — fork：伺服器已有同一部位的出場條件時，不建立瀏覽器的停損停利。
//
// 接點：src/lib/trigger-engine.ts 的指令匯流排 handle（所有視窗的觸價單指令進入執行視窗的唯一入口）。
// 清單取自最近一次 leases 回應（engine-link）。
// - 這個頁面從未連上引擎（沒有部署）：一律放行，現有行為不變。
// - 連上過但清單逾時：拒絕新增、增量、恢復與待確認送出，因為無法排除重複出場；重新整理頁面會歸零。
// - 刪除、暫停、減量、待確認的保留與取消：永遠放行。
// - 括號單在進場單送出之後才登記，擋下會讓新部位沒有保護，所以只列入摘要（exit-digest）。

import type { NewTrigger, TriggerOrder, TriggerPatch } from '../../lib/trigger-engine';
import { LEASE_TTL_MS } from '../core/model';
import { connectedThisSession, engineListAge, getEngineList, requestEngineRefresh } from './engine-link';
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

/** 清單超過這麼久沒有更新就不能用來排除衝突（續租每 30 秒；背景分頁的計時器可能慢到 1 分鐘） */
export const ENGINE_LIST_MAX_AGE_MS = LEASE_TTL_MS;

export const STALE_LIST_TEXT = '暫時讀不到伺服器條件單，無法確認同一部位是否已有停損停利，所以沒有執行。正在重新讀取，請稍後再試；若已停用條件單伺服器，請重新整理執行停損停利的主視窗';

type Subject = { trigger: NewTrigger | TriggerOrder; /** 不增加出場量的修改：清單逾時也放行 */ keepsSize?: boolean };

const reducesOnly = (t: TriggerOrder, p: TriggerPatch): boolean =>
    p.quantity !== undefined && p.quantity <= t.quantity && p.price === undefined && p.send === undefined && p.validity === undefined;

function subjectsOf(cmd: GuardCommand, triggers: readonly TriggerOrder[]): Subject[] {
    const byId = (id: string | undefined) => triggers.filter(t => t.id === id);
    const known = (n: NewTrigger) => !!n.requestId && triggers.some(t => t.requestId === n.requestId); // 重送的同一個指令
    // 已暫停的修改後仍是暫停，恢復時才檢查
    const modified = (id: string, patch: TriggerPatch): Subject[] => byId(id)
        .filter(t => !t.paused && !reducesOnly(t, patch))
        .map(t => ({ trigger: t, keepsSize: patch.quantity === undefined || patch.quantity <= t.quantity }));
    switch (cmd.op) {
        case 'add':
        case 'add-chart-exit':
            return cmd.trigger && !known(cmd.trigger) ? [{ trigger: cmd.trigger }] : [];
        case 'add-group':
            return (cmd.triggers ?? []).filter(n => !known(n)).map(trigger => ({ trigger }));
        case 'modify':
            return cmd.id && cmd.patch ? modified(cmd.id, cmd.patch) : [];
        case 'modify-group':
            return (cmd.patches ?? []).flatMap(p => modified(p.id, p.patch));
        case 'resume':
            return byId(cmd.id).map(trigger => ({ trigger }));
        case 'group':
            return cmd.action === 'resume' ? (cmd.ids ?? []).flatMap(byId).map(trigger => ({ trigger })) : [];
        case 'resolve-pending':
            return cmd.choice === 'send' ? byId(cmd.id).map(trigger => ({ trigger })) : [];
        default:
            return [];
    }
}

/** 有衝突（或無法排除）時丟出給使用者看的原因；指令因此不執行 */
export function assertNoServerExit(cmd: GuardCommand, triggers: readonly TriggerOrder[]): void {
    if (!connectedThisSession()) return;
    const exits = subjectsOf(cmd, triggers).flatMap(s => {
        const exit = triggerExit(s.trigger);
        return exit ? [{ ...s, exit }] : [];
    });
    if (!exits.length) return;
    const taken = getEngineList()?.engineExits.find(p => exits.some(e => samePosition(e.exit, p)));
    if (taken) {
        throw new Error(`伺服器條件單已有 ${taken.code} 這個部位的${taken.exitSide === 'Sell' ? '賣出' : '買進'}出場條件，為避免重複出場，沒有執行。`
            + '要改用這裡的停損停利，請先在手機版「條件單」取消那一筆');
    }
    if (engineListAge() > ENGINE_LIST_MAX_AGE_MS) {
        requestEngineRefresh();
        if (exits.some(e => !e.keepsSize)) throw new Error(STALE_LIST_TEXT);
    }
}
