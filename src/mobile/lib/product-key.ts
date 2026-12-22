// src/mobile/lib/product-key.ts — 手機版的商品識別鍵（首屏，保持精簡）
//
// 與上游連動鍵一致（src/lib/contract-key.ts 的 contractLinkKey）：台股＝裸代碼（2330、TXFR1），美股＝`US:CODE`（US:AAPL），
// 美股指數＝`US:IND:CODE`（US:IND:COMP；COMP 也是個股代碼，型別段不可省）。
// 路由、自選列 key、行情 store（useQuote）、合約快取（ensureContract／useContract）都用同一個鍵；台股鍵等於原本的裸代碼，不必遷移。
// - isValidProductCode：只認裸代碼白名單（英數與 . _ -，最長 32 字；防止任意字串進入 API 查詢）。
// - isValidProductKey：裸代碼白名單，或 `US:` 加英文字母開頭、最長 16 字的大寫代碼（英數與 . -）。
//   美股指數多一段 `IND:`，代碼規則相同；和個股一樣只看盤。
//   上游清單裡少數代碼帶 `+`（例如 AMPX+）不在白名單內：手機不支援這些（路由擋掉）。

import { contractLinkKey, isUsKey, US_KEY_PREFIX, usLinkKey } from '../../lib/contract-key';

export { isUsKey };
/** 合約的列 key／路由鍵（＝ contractLinkKey：台股裸代碼、美股 `US:CODE`） */
export const rowKeyOf = contractLinkKey;

const CODE_RE = /^[A-Za-z0-9._-]{1,32}$/;
const US_KEY_RE = /^US:(?:IND:)?[A-Z][A-Z0-9.-]{0,15}$/;

/** 裸代碼（台股）白名單 */
export function isValidProductCode(code: string): boolean {
    return CODE_RE.test(code);
}

/** 商品鍵白名單：台股裸代碼，或正規化後的美股鍵（`US:AAPL`、`US:IND:COMP`） */
export function isValidProductKey(key: string): boolean {
    return isUsKey(key) ? US_KEY_RE.test(key) : CODE_RE.test(key);
}

/**
 * 外部字串（路由、本機紀錄）→ 正規商品鍵；不合法回 null。
 * 美股前綴不分大小寫、代碼轉大寫（`us:aapl` → `US:AAPL`）；台股裸代碼原樣（不改大小寫，與既有行為相同）。
 */
export function normalizeProductKey(raw: string): string | null {
    const key = /^us:/i.test(raw) ? `${US_KEY_PREFIX}${raw.slice(US_KEY_PREFIX.length).toUpperCase()}` : raw;
    return isValidProductKey(key) ? key : null;
}

/** 顯示用代碼：美股去掉前綴（US:AAPL → AAPL、指數 US:IND:COMP → COMP；美股代碼不含 `:`），台股原樣 */
export function displayCode(key: string): string {
    return isUsKey(key) ? key.slice(key.lastIndexOf(':') + 1) : key;
}

/**
 * 搜尋建議的商品鍵（與上游 lib/product-search suggestionLinkKey 相同規則）。放在這裡：自選頁（首屏）不能 import 上游搜尋模組，
 * 面板測試也以只有 searchProducts 的替身取代該模組。
 */
export function suggestionKey(s: { code: string; region?: string; key?: string }): string {
    return s.key ?? (s.region === 'US' ? usLinkKey(s.code) : s.code);
}
