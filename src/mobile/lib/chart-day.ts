// src/mobile/lib/chart-day.ts — 交易頁圖表目前顯示的交易日
//
// 圖表由歷史資料決定要顯示哪一天（盤前、晚上、週末、連假都是最近一個交易日）；「分價」要和它同一天，所以由圖表寫在這裡，
// 分價不必自己再查一次。換週期重建圖表時沿用，離開交易頁（圖表卸載）才清掉。
// 圖表讀取失敗或沒有資料時不猜（今天可能是週末、假日）：已經知道的留著，還不知道就標成不知道並交出重試。

import { useSyncExternalStore } from 'react';

let shown: { code: string; day: string } | { code: string; day: null; retry: () => void } | null = null;
const listeners = new Set<() => void>();

/** day：'YYYY-MM-DD' */
export function setChartDay(code: string, day: string): void {
    if (shown?.code === code && shown.day === day) return;
    shown = { code, day };
    listeners.forEach(l => l());
}

/** 圖表沒有資料可以判斷是哪一天；已經知道的不蓋掉。retry：重新載入圖表 */
export function setChartDayUnknown(code: string, retry: () => void): void {
    if (shown?.code === code) return;
    shown = { code, day: null, retry };
    listeners.forEach(l => l());
}

/** 圖表卸載：只清自己這一檔的 */
export function clearChartDay(code: string): void {
    if (shown?.code !== code) return;
    shown = null;
    listeners.forEach(l => l());
}

export const getChartDay = (code: string): string | null => (shown?.code === code ? shown.day : null);

function subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

/** 這一檔的圖表顯示哪一天；還不知道時 null */
export function useChartDay(code: string): string | null {
    return useSyncExternalStore(subscribe, () => getChartDay(code), () => null);
}

/** 圖表沒有資料、不知道是哪一天：重新載入圖表；其他時候 null */
export function useChartDayRetry(code: string): (() => void) | null {
    return useSyncExternalStore(subscribe, () => (shown?.code === code && shown.day === null ? shown.retry : null), () => null);
}
