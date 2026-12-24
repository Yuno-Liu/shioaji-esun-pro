// src/mobile/lib/price-alert-link.ts — 到價提醒在首屏需要的最小部分
//
// 首屏只要知道三件事：有沒有提醒（有才載入監看模組）、使用者要不要打開提醒面板、通知裡帶著哪些提醒。
// 提醒的內容與檢查在 price-alerts.ts，監看在 price-alert-watch.ts，都是用到才載入。
// 提醒只通知，不下單：這裡唯一的動作是打開面板或交易頁。

import { useSyncExternalStore } from 'react';
import type { AppNotice } from '../../lib/trade';
import { formatRoute, navigate } from './hash-router';
import { dropSourceSymbolList } from './symbol-list';

/** 只存在這台裝置；格式見 price-alerts.ts */
export const PRICE_ALERTS_KEY = 'sj-mobile-price-alerts-v1';

export function readAlertsRaw(): string | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage.getItem(PRICE_ALERTS_KEY);
    } catch {
        return null;
    }
}

/** 有沒有還沒通知的提醒：只看文字，不解析（內容由 price-alerts.ts 檢查） */
export const alertsWanted = (): boolean => !!readAlertsRaw()?.includes('"state":"active"');

const changed = new Set<() => void>();
/** 提醒有變動：這個分頁寫入（price-alerts.ts 呼叫），或別的分頁寫入（storage 事件） */
export const alertsChanged = () => changed.forEach(l => l());
const onStorage = (e: StorageEvent) => { if (e.key === PRICE_ALERTS_KEY || e.key === null) alertsChanged(); };
export function subscribeAlertsChanged(listener: () => void): () => void {
    if (changed.size === 0 && typeof window !== 'undefined') window.addEventListener?.('storage', onStorage);
    changed.add(listener);
    return () => {
        changed.delete(listener);
        if (changed.size === 0 && typeof window !== 'undefined') window.removeEventListener?.('storage', onStorage);
    };
}
export const useAlertsWanted = (): boolean => useSyncExternalStore(subscribeAlertsChanged, alertsWanted, () => false);

// ---- 提醒面板 ----

/** code：要設定提醒的商品；null＝只看全部提醒 */
export interface AlertSheetView { code: string | null }
let view: AlertSheetView | null = null;
const viewListeners = new Set<() => void>();
function setView(next: AlertSheetView | null) {
    view = next;
    viewListeners.forEach(l => l());
}
export const openPriceAlerts = (code: string | null) => setView({ code });
export const closePriceAlerts = () => { if (view) setView(null); };
export const getAlertSheetView = () => view;
export function subscribeAlertSheetView(listener: () => void): () => void {
    viewListeners.add(listener);
    return () => { viewListeners.delete(listener); };
}

// ---- 通知 ----

/** 通知裡的一則提醒 */
export interface AlertNoticeItem {
    /** 商品代碼（開交易頁用） */
    code: string;
    /** 名稱＋代碼 */
    name: string;
    /** 條件與價格，例如「漲到 600 以上，成交 601」 */
    text: string;
}
/** lib 的通知紀錄會原樣保留多出來的欄位 */
export interface AlertNotice extends AppNotice { alerts: AlertNoticeItem[] }

export function alertItemsOf(notice: AppNotice): AlertNoticeItem[] | null {
    const alerts = (notice as Partial<AlertNotice>).alerts;
    return Array.isArray(alerts) && alerts.length > 0 ? alerts : null;
}

/** 從提醒開交易頁：不是從清單點進來，不沿用之前剛好停在這一檔的來源清單（上一檔／下一檔）。已經在這一檔的交易頁時清單照舊 */
export function openAlertTrade(code: string): void {
    const route = { name: 'trade', code } as const;
    if (typeof location === 'undefined' || location.hash !== formatRoute(route)) dropSourceSymbolList(code);
    navigate(route);
}

/** 點通知：只有一檔就開它的交易頁，好幾檔就開提醒清單。永遠不開下單面板 */
export function openAlertItems(items: readonly AlertNoticeItem[]): void {
    const codes = new Set(items.map(i => i.code));
    if (codes.size === 1) openAlertTrade(items[0]!.code);
    else openPriceAlerts(null);
}
