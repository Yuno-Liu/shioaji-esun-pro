// src/mobile/lib/watch-prefs.ts — 自選頁的裝置偏好：迷你走勢、漲跌停整列填滿、公司標誌（帳戶頁「顯示」）與各清單的列大小
//
// - 三個開關都預設開啟；存 localStorage（'0'＝關、其他＝開）。讀寫都包 try/catch，不可用時只在本次有效。
// - 迷你走勢關閉時自選頁不掛載走勢欄，也就完全不發 K 線請求（lib/watch-sparkline-data.ts 只在列可見且開啟時排隊）。
// - 公司標誌關閉時不掛載標誌、不載入標誌索引的讀取器，對外部網站（shioaji-data）沒有任何請求。
// - 列大小（標準／緊湊／大字）每個清單各自記住（清單 id → 大小）；沒有設定、讀不到或值不對時是標準。標準不存。
//   改名會換清單 id：由名稱面板（components/watch-list-sheet.tsx）把設定帶到新 id。
// - 獨立成檔、不併入 ui-settings（sj-mobile-ui-v1）：那份設定的形狀被既有測試精確比對。

import { useSyncExternalStore } from 'react';

export const WATCH_SPARK_KEY = 'sj-mobile-watch-spark';
export const WATCH_LIMIT_ROW_KEY = 'sj-mobile-watch-limit-row';
export const WATCH_LOGO_KEY = 'sj-mobile-watch-logo';
export const WATCH_DENSITY_KEY = 'sj-mobile-watch-density-v1';

const cache = new Map<string, string | null>();
const listeners = new Set<() => void>();

function read(key: string): string | null {
    if (!cache.has(key)) {
        let raw: string | null = null;
        try {
            raw = localStorage.getItem(key);
        } catch {
            // 不可用：當作沒有設定
        }
        cache.set(key, raw);
    }
    return cache.get(key)!;
}

function write(key: string, value: string): void {
    cache.set(key, value);
    try {
        localStorage.setItem(key, value);
    } catch {
        // 無痕或配額不足：只在本次有效
    }
    listeners.forEach(l => l());
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

const flag = (key: string) => {
    const get = () => read(key) !== '0';
    return {
        get,
        set: (next: boolean) => { if (get() !== next) write(key, next ? '1' : '0'); },
        use: () => useSyncExternalStore(subscribe, get, get),
    };
};

export const { get: getWatchSparklineEnabled, set: setWatchSparklineEnabled, use: useWatchSparklineEnabled } = flag(WATCH_SPARK_KEY);
/** 漲停／跌停時整列填滿漲跌色；關閉時只有成交價是實心底 */
export const { get: getWatchLimitRow, set: setWatchLimitRow, use: useWatchLimitRow } = flag(WATCH_LIMIT_ROW_KEY);
/** 列首公司標誌 */
export const { get: getWatchLogo, set: setWatchLogo, use: useWatchLogo } = flag(WATCH_LOGO_KEY);

/** 列大小：標準、緊湊（一個畫面看更多列）、大字 */
export type WatchDensity = 'standard' | 'compact' | 'large';

function densities(): Record<string, unknown> {
    try {
        const v: unknown = JSON.parse(read(WATCH_DENSITY_KEY)!);
        if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
        // 內容損毀：當作沒有設定
    }
    return {};
}

export function getWatchDensity(listId: string): WatchDensity {
    const v = densities()[listId];
    return v === 'compact' || v === 'large' ? v : 'standard';
}

export function setWatchDensity(listId: string, next: WatchDensity): void {
    if (!listId || getWatchDensity(listId) === next) return;
    const { [listId]: _, ...rest } = densities();
    write(WATCH_DENSITY_KEY, JSON.stringify(next === 'standard' ? rest : { ...rest, [listId]: next }));
}

export function useWatchDensity(listId: string): WatchDensity {
    const get = () => getWatchDensity(listId);
    return useSyncExternalStore(subscribe, get, get);
}

/** 測試用：清掉記憶體中的值，下次讀取重新載入 */
export function resetWatchPrefsForTest(): void {
    cache.clear();
    listeners.clear();
}
