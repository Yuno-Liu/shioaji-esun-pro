// src/mobile/lib/error-record.ts — 畫面錯誤的簡短文字與本機紀錄（手機看不到 console，留給事後查原因）
//
// 只存在這個裝置的 localStorage，最多 MAX_RECORDS 筆，不上傳。存之前先遮掉可能是個資的內容：
// - 雙引號之間的文字：JSON 解析錯誤會附上一段伺服器回應，可能有姓名與帳號。
// - 含連續三個以上數字的字串：帳號、身分證字號、金額、數量。
// - 網址只留檔名：主機名稱會透露使用者的電腦。

export const ERROR_RECORD_KEY = 'sj-mobile-ui-errors';
export const MAX_RECORDS = 5;
const MAX_TEXT = 160;

/** count：同一個錯誤出現的次數（只有一次時沒有），at 是最近一次 */
export interface UiErrorRecord { at: string; where: string; text: string; count?: number }

/** 錯誤 → 遮過個資的一行文字 */
export function errorSummary(error: unknown): string {
    const raw = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === 'string' ? error : '';
    return raw
        .replace(/".*"/gs, '"…"')
        .replace(/https?:\/\/[^\s?#]*\/([^\s?#]*)\S*/g, '$1')
        .replace(/[\w*.,-]*\d{3,}[\w*.,-]*/g, '***')
        .replace(/\s+/g, ' ')
        .slice(0, MAX_TEXT)
        .trim() || '沒有錯誤說明';
}

/** 記下一筆（新的在後）。同樣的錯誤只更新時間與次數：每一列的走勢或圖示都載入失敗時，不會擠掉其他錯誤。讀寫失敗一律忽略 */
export function recordUiError(where: string, error: unknown): void {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(ERROR_RECORD_KEY) ?? '[]');
        const list = Array.isArray(saved) ? saved as (UiErrorRecord | null)[] : [];
        const text = errorSummary(error);
        const same = list.find(r => r?.where === where && r.text === text);
        const next: UiErrorRecord = { at: new Date().toISOString(), where, text, ...(same ? { count: (same.count ?? 1) + 1 } : {}) };
        localStorage.setItem(ERROR_RECORD_KEY, JSON.stringify([...list.filter(r => r !== same), next].slice(-MAX_RECORDS)));
    } catch {
        // 無痕模式、配額不足或內容損壞：不記
    }
}
