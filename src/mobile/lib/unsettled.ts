// src/mobile/lib/unsettled.ts — 「還沒有確定結果的動作」的唯一登記處（首屏；延遲載入的 chunk 之間共用同一份狀態）
//
// 新單、平倉、批次出清、改價／減量／刪單、條件單寫入都登記在這裡；重新整理會丟掉提示與防重送狀態，
// 所以新版提示（components/update-prompt.tsx）在 anyUnsettled() 為 true 時不顯示。
// - trackUnsettled()：送出中。回傳的 release 在有結果時呼叫。同一筆委託的防重送（isUnsettled）也看這裡。
// - holdUntilOrdersRead()：委託結果未知。之後「才開始」的委託讀取完整成功才解除；早就在讀的那一次可能沒有這筆，不算。
// 不會永遠擋住：沒有逾時的請求（改價、減量）帶 slowMs，超過後改成同樣等一次較晚的委託讀取；防重送則仍等到請求結束。

import { getTradingState, subscribeTradingState } from '../../lib/trading-state';

/** qtyConfirm：減量已送出、結果還沒確認；outcome：結果未知；cond：條件單寫入 */
export type UnsettledKind = 'amend' | 'cancel' | 'qtyConfirm' | 'outcome' | 'cond';

interface Entry { kind: UnsettledKind; id: string; blocks: boolean }

const entries = new Set<Entry>();
const listeners = new Set<() => void>();
const changed = () => { for (const l of [...listeners]) l(); };

/** 現在之後才開始的委託讀取完整成功時呼叫一次；回傳取消函式 */
function onLaterOrdersRead(done: () => void): () => void {
    const updatedAt = () => getTradingState().queries.orders.updatedAt;
    let running = getTradingState().loading;
    let before = updatedAt();
    const off = subscribeTradingState(() => {
        if (getTradingState().loading) return;
        const at = updatedAt();
        if (running) {
            // 登記時就在進行的那一次讀完了：不算
            running = false;
            before = at;
        } else if (at !== null && at !== before) {
            off();
            done();
        }
    });
    return off;
}

/** 登記一個進行中的動作；回傳的 release 只會生效一次 */
export function trackUnsettled(kind: UnsettledKind, id: string, slowMs?: number): () => void {
    const entry: Entry = { kind, id, blocks: true };
    entries.add(entry);
    changed();
    let stop = () => {};
    const timer = slowMs === undefined ? undefined : setTimeout(() => {
        stop = onLaterOrdersRead(() => { entry.blocks = false; changed(); });
    }, slowMs);
    return () => {
        if (!entries.delete(entry)) return;
        clearTimeout(timer);
        stop();
        changed();
    };
}

/** 委託送出後結果未知時呼叫（新單、平倉、批次出清、改刪單） */
export function holdUntilOrdersRead(): void {
    onLaterOrdersRead(trackUnsettled('outcome', ''));
}

/** 這一筆還有同類的動作沒有結束 */
export function isUnsettled(kind: UnsettledKind, id: string): boolean {
    return [...entries].some(e => e.kind === kind && e.id === id);
}

export function anyUnsettled(): boolean {
    return [...entries].some(e => e.blocks);
}

export function subscribeUnsettled(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 測試用 */
export function resetUnsettledForTest(): void {
    entries.clear();
    changed();
}
