// src/mobile/lib/csv-share.ts — 手機匯出 CSV 的交付方式：系統分享面板，不支援時走瀏覽器下載
//
// - iPhone 主畫面 Web App 常忽略 <a download>：navigator.canShare({ files }) 為 true 時改用 navigator.share 分享檔案。
// - iOS 只接受使用者手勢內的 share()：匯出模組在按鈕出現時就已載入，按下時同步組好文字並直接呼叫 deliverCsv；
//   這裡在 share() 之前沒有任何 await。
// - 使用者關閉分享面板（AbortError）回傳 'cancelled'，不是錯誤。其他失敗照實丟出，不改走下載（主畫面 Web App 的下載
//   可能沒有反應，不能說成已匯出）。

import { saveCsv } from '../../lib/deals-export';

export type CsvDelivery = 'shared' | 'saved' | 'cancelled';

export const SHARE_ERROR_TEXT = {
    gesture: '系統沒有開啟分享面板，請再按一次匯出',
    pending: '上一次分享還沒有結束，請先關閉分享面板再試',
} as const;

function shareableFile(csv: string, fileName: string): File | null {
    try {
        if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return null;
        const file = new File([csv], fileName, { type: 'text/csv' });
        return navigator.canShare({ files: [file] }) ? file : null;
    } catch {
        return null;
    }
}

/** 必須在使用者手勢內直接呼叫（呼叫前不可 await） */
export async function deliverCsv(csv: string, fileName: string, title: string): Promise<CsvDelivery> {
    const file = shareableFile(csv, fileName);
    if (!file) return (await saveCsv(csv, fileName, title)) === null ? 'cancelled' : 'saved';
    try {
        await navigator.share({ files: [file] });
        return 'shared';
    } catch (error) {
        const name = (error as { name?: unknown } | null)?.name;
        if (name === 'AbortError') return 'cancelled';
        if (name === 'NotAllowedError') throw new Error(SHARE_ERROR_TEXT.gesture);
        if (name === 'InvalidStateError') throw new Error(SHARE_ERROR_TEXT.pending);
        throw error;
    }
}
