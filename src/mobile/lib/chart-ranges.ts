// src/mobile/lib/chart-ranges.ts — 手機圖表週期與查詢區間（規格 §9.3，純函式）
//
// 週期＝走勢，或 K 線週期 id（上游 lib/chart-interval：`<N>m`，N 為 1–240；`1D`）。
// K 線端點只回 1 分 K，資料量與天數成正比（股票每日約 270 根；期貨日盤＋夜盤約 1,140 根），
// 手機版縮短查詢區間；自訂 N 分取不小於 N 的那一級，任何 N 的天數都有上限：
//
// | 週期    | 股票   | 期貨／選擇權 |
// |---------|--------|--------------|
// | 走勢    | 當日   | 當日（日盤／夜盤依 sessionWindowFor()） |
// | 1 分    | 1 天   | 1 天 |
// | ≤5 分   | 5 天   | 3 天 |
// | ≤15 分  | 10 天  | 5 天 |
// | ≤30 分  | 15 天  | 8 天 |
// | ≤60 分  | 20 天  | 10 天 |
// | ≤120 分 | 40 天  | 15 天 |
// | ≤240 分 | 60 天  | 20 天 |
// | 日      | 120 天 | 35 天 |
//
// 日 K 另可往左載入更早的資料（chart-daily-older.ts）：每段天數同上表，股票最多到 1,095 天前、期權 365 天前。

import { DEFAULT_CHART_FAVORITES, intervalLabel, intervalMinutes, isChartInterval, type ChartInterval } from '../../lib/chart-interval';
import type { SecurityType } from '../../lib/types/contract';
import { dateStrOffset } from '../../lib/utils/kbars';

export type ChartPeriod = 'line' | ChartInterval;

export interface ChartPeriodDef {
    key: ChartPeriod;
    /** 週期列的按鈕文字 */
    label: string;
    /** 聚合分鐘數（走勢＝1；日 K＝1440） */
    minutes: number;
}

export function periodDef(period: ChartPeriod): ChartPeriodDef {
    if (period === 'line') return { key: period, label: '走勢', minutes: 1 };
    return { key: period, label: period === '1D' ? '日' : intervalLabel(period), minutes: intervalMinutes(period) };
}

/** 週期列：走勢固定在最前面，其餘是常用週期；目前選的週期不在常用裡時仍列在最後（看得到自己在看什麼） */
export function periodRow(favorites: readonly ChartInterval[], current: ChartPeriod): ChartPeriodDef[] {
    const keys: ChartPeriod[] = ['line', ...favorites];
    if (!keys.includes(current)) keys.push(current);
    return keys.map(periodDef);
}

/** 預設的週期列 */
export const CHART_PERIODS: readonly ChartPeriodDef[] = periodRow(DEFAULT_CHART_FAVORITES, 'line');

/** 加入常用週期：照分鐘數插進去，其他的順序不動 */
export function addFavorite(favorites: readonly ChartInterval[], id: ChartInterval): ChartInterval[] {
    if (favorites.includes(id)) return [...favorites];
    const at = favorites.findIndex(f => intervalMinutes(f) > intervalMinutes(id));
    return at < 0 ? [...favorites, id] : [...favorites.slice(0, at), id, ...favorites.slice(at)];
}

export const DEFAULT_CHART_PERIOD: ChartPeriod = 'line';

/** 圖上最多保留的已聚合 K 棒數（規格 §9.3、§9.4） */
export const MAX_CHART_BARS = 5000;

/**
 * 走勢（當日）查詢的天數範圍：與桌面 intraday-chart 相同，查最近 4 天到明天，
 * 再以 pickIntradayWindow() 挑出最新（或進行中）的時段——週末、假日、開盤前也看得到上一段；
 * 期貨夜盤跨午夜的 K 棒掛在隔天日期，所以結束日是明天。
 */
export const INTRADAY_LOOKBACK_DAYS = 4;

/** 有夜盤的商品（期貨、選擇權）用較短的區間 */
export function isFuturesLike(secType: SecurityType): boolean {
    return secType === 'FUT' || secType === 'OPT';
}

/** [分鐘數上限, 天數]：取第一個不小於 N 的；日 K 是最後一級 */
export type RangeTiers = readonly (readonly [minutes: number, days: number])[];
const STOCK_DAYS: RangeTiers = [[1, 1], [5, 5], [15, 10], [30, 15], [60, 20], [120, 40], [240, 60], [1440, 120]];
const FUTURES_DAYS: RangeTiers = [[1, 1], [5, 3], [15, 5], [30, 8], [60, 10], [120, 15], [240, 20], [1440, 35]];

export function tierDays(tiers: RangeTiers, minutes: number): number {
    return (tiers.find(([max]) => minutes <= max) ?? tiers[tiers.length - 1]!)[1];
}

export function isChartPeriod(v: unknown): v is ChartPeriod {
    return v === 'line' || isChartInterval(v);
}

/** 手機查詢天數；走勢回傳 0（＝當日，實際查詢範圍見 chartQueryRange） */
export function mobileRangeDays(period: ChartPeriod, secType: SecurityType): number {
    if (period === 'line') return 0;
    return tierDays(isFuturesLike(secType) ? FUTURES_DAYS : STOCK_DAYS, intervalMinutes(period));
}

/** 日 K 往左最多載入到幾個日曆日前 */
export function dailyLimitDays(secType: SecurityType): number {
    return isFuturesLike(secType) ? 365 : 1095;
}

/** 歷史查詢（fetchMobileChartHistory）的起訖日（台灣日期 YYYY-MM-DD） */
export function chartQueryRange(period: ChartPeriod, secType: SecurityType): { start: string; end: string } {
    if (period === 'line') return { start: dateStrOffset(INTRADAY_LOOKBACK_DAYS), end: dateStrOffset(-1) };
    return { start: dateStrOffset(mobileRangeDays(period, secType)), end: dateStrOffset(0) };
}

/** 只保留最後 max 根（不改動輸入陣列） */
export function capBars<T>(bars: readonly T[], max = MAX_CHART_BARS): T[] {
    return bars.length > max ? bars.slice(bars.length - max) : bars.slice();
}
