// src/mobile/components/watch-transfer-sheet.tsx — 自選多選「移動／複製」：選目的清單（在延遲載入的編輯 chunk；設計規格 §7.2）
//
// - 只有畫面：列出其他自選清單（依這台裝置的群組順序），選一個後按「複製」或「移動」。寫入一律交給 hook 的 transferSymbols
//   （components/watch-edit-controls.tsx 呼叫）：先加入目的清單並以寫入回應確認，成功才從來源移除；已有的不重複加入。
// - 進行中不可關閉、不可改選。只改自選，不下單（S1）。

import { useEffect, useId, useState } from 'react';
import { orderLists } from '../lib/watch-list-order';
import type { MobileWatchlist } from '../lib/watchlist-context';
import { button } from '../styles/controls.css';
import { pressableRow } from '../styles/primitives.css';
import * as edit from '../styles/watch-edit.css';
import { BottomSheet } from './bottom-sheet';

export function WatchTransferSheet({ open, count, wl, running, disabled, onClose, onTransfer }: {
    open: boolean;
    /** 已選幾檔 */
    count: number;
    wl: Pick<MobileWatchlist, 'serverLists' | 'activeListId'>;
    running: boolean;
    /** 清單忙碌或載入失敗：不可送出 */
    disabled: boolean;
    onClose: () => void;
    onTransfer: (targetId: string, move: boolean) => void;
}) {
    const name = useId();
    const lists = orderLists(wl.serverLists.filter(l => l.id !== wl.activeListId));
    const [picked, setPicked] = useState<string | null>(null);
    useEffect(() => { if (open) setPicked(null); }, [open]);
    // 只有一個目的清單時直接選好
    const target = lists.find(l => l.id === picked) ?? (lists.length === 1 ? lists[0] : undefined);
    const blocked = disabled || running || !target || !count;
    return (
        <BottomSheet
            open={open}
            onClose={onClose}
            dismissible={!running}
            title={`移動或複製 ${count} 檔`}
            testId='watch-transfer'
            footer={(
                <div className={edit.actions}>
                    <button type='button' className={button.neutral} disabled={blocked} onClick={() => target && onTransfer(target.id, false)} data-testid='watch-transfer-copy'>
                        複製
                    </button>
                    <button type='button' className={button.primary} disabled={blocked} onClick={() => target && onTransfer(target.id, true)} data-testid='watch-transfer-move'>
                        移動
                    </button>
                </div>
            )}
        >
            <div className={edit.sheetBody}>
                <p className={edit.note}>選擇目的清單。已在目的清單的商品不會重複加入，移動時也會留在目前的清單。自選清單與桌面共用。</p>
                <ul className={edit.sheetList} aria-label='目的清單' data-testid='watch-transfer-lists'>
                    {lists.map(l => (
                        <li key={l.id}>
                            <label className={`${edit.sheetItem} ${pressableRow}`} data-list-id={l.id} data-testid='watch-transfer-list'>
                                <input
                                    type='radio'
                                    name={name}
                                    className={edit.radio}
                                    checked={l === target}
                                    disabled={running}
                                    onChange={() => setPicked(l.id)}
                                    data-testid='watch-transfer-radio'
                                />
                                <span className={edit.itemName}>{l.name}</span>
                                <span className={edit.itemMeta}>{`${l.contracts.length} 檔`}</span>
                            </label>
                        </li>
                    ))}
                </ul>
                <p className={edit.note} role='status' data-testid='watch-transfer-progress'>{running ? '處理中…' : ''}</p>
            </div>
        </BottomSheet>
    );
}
