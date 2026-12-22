// src/mobile/lib/chart-log-scale.ts — 交易圖表的對數價格座標（本裝置設定，預設關＝線性）
//
// 只套用在 K 線主圖（trade-chart.tsx）；走勢、指標副圖、組合商品一律線性。讀寫 localStorage 失敗時只在本次有效。

import { useSyncExternalStore } from 'react';

export const CHART_LOG_SCALE_KEY = 'sj-mobile-chart-log-scale';

const listeners = new Set<() => void>();
let current: boolean | null = null;

function load(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(CHART_LOG_SCALE_KEY) === 'true';
    } catch {
        return false;
    }
}

export function getChartLogScale(): boolean {
    current ??= load();
    return current;
}

export function setChartLogScale(next: boolean): void {
    if (next === getChartLogScale()) return;
    current = next;
    try {
        if (next) localStorage.setItem(CHART_LOG_SCALE_KEY, 'true');
        else localStorage.removeItem(CHART_LOG_SCALE_KEY);
    } catch {
        // 無痕或配額不足：只在本次有效
    }
    listeners.forEach(l => l());
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function useChartLogScale(): boolean {
    return useSyncExternalStore(subscribe, getChartLogScale, getChartLogScale);
}

/** 測試用：下次讀取重新從 localStorage 載入 */
export function resetChartLogScaleForTest(): void {
    current = null;
    listeners.clear();
}
