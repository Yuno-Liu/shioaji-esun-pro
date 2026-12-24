// src/mobile/lib/chart-day-only.ts — K 線「僅日盤」（本裝置設定，預設關）
//
// 只有會在夜盤交易的期貨、選擇權能用；走勢不套用（它本來就一次畫一個時段）。
// 日盤時間照商品自己的（lib/futures-hours）：多數 08:45–13:45，黃金、匯率到 16:15。
// 歷史、即時成交、日 K 較早的資料、我的成交用同一個判斷（lib/intraday-session）。

import { useSyncExternalStore } from 'react';
import { CLOSE_GRACE, daySessionLabel, isDaySessionTick, sessionKindOf, sessionWindowFor, type SessionKind } from '../../lib/intraday-session';
import type { ContractInfo } from '../../lib/types/contract';
import { tradesAtNight } from './deriv-sessions';

export const CHART_DAY_ONLY_KEY = 'sj-mobile-chart-day-only';

const listeners = new Set<() => void>();
let current: boolean | null = null;

function load(): boolean {
    try {
        return typeof localStorage !== 'undefined' && localStorage.getItem(CHART_DAY_ONLY_KEY) === 'true';
    } catch {
        return false;
    }
}

export function getChartDayOnly(): boolean {
    current ??= load();
    return current;
}

export function setChartDayOnly(next: boolean): void {
    if (next === getChartDayOnly()) return;
    current = next;
    try {
        if (next) localStorage.setItem(CHART_DAY_ONLY_KEY, 'true');
        else localStorage.removeItem(CHART_DAY_ONLY_KEY);
    } catch {
        // 無痕或配額不足：只在本次有效
    }
    listeners.forEach(l => l());
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function useChartDayOnly(): boolean {
    return useSyncExternalStore(subscribe, getChartDayOnly, getChartDayOnly);
}

/** 這個商品的日盤時間（`08:45–13:45`）；沒有夜盤、不能切換的回 null */
export function dayOnlyHours(contract: ContractInfo): string | null {
    return contract.region !== 'US' && tradesAtNight(contract) ? daySessionLabel(sessionKindOf(contract)) : null;
}

/** 日盤成交的時間；夜盤、盤外回 null。收盤時的那一筆（13:45:00 之後幾秒）算在日盤最後一分鐘，不另開一根 */
export function dayTradeTime(kind: SessionKind, time: number): number | null {
    if (!isDaySessionTick(kind, time)) return null;
    const { end } = sessionWindowFor(kind, time - CLOSE_GRACE);
    return Math.min(time, end - 1);
}

/** `12/25 13:45`（台北牆鐘編碼的秒） */
export function dayOnlyTimeText(time: number): string {
    const iso = new Date(time * 1000).toISOString();
    return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))} ${iso.slice(11, 16)}`;
}

/** 測試用：下次讀取重新從 localStorage 載入 */
export function resetChartDayOnlyForTest(): void {
    current = null;
    listeners.clear();
}
