// src/mobile/lib/away-notice.ts — 離開期間整理的通知內容，與點開清單的狀態
//
// 和 away-summary.ts（監看與比對）分開：toast 與通知中心只用這個檔，不必帶入交易狀態。

import { secretMoney } from '../../lib/privacy';
import type { AppNotice } from '../../lib/trade';

/** 通知內文最多列幾筆，其餘寫「等 N 筆」 */
export const AWAY_LINES = 3;

export interface AwayItem {
    /** 委託列識別 orderRowId */
    tradeId: string;
    kind: 'filled' | 'rejected';
    code: string;
    name: string;
    side: '買進' | '賣出';
    /** 離開期間成交的數量；被拒為委託數量 */
    quantity: number;
    unit: string;
    /** 還有沒成交的量 */
    partial: boolean;
}

/** 通知帶著可點開的委託；lib 的通知紀錄會原樣保留多出來的欄位 */
export interface AwayNotice extends AppNotice {
    orders: AwayItem[];
    /** 委託沒有全部讀到時的說明 */
    note?: string;
}

export function awayNoteOf(notice: AppNotice): string | undefined {
    return (notice as Partial<AwayNotice>).note;
}
export function awayItemsOf(notice: AppNotice): AwayItem[] | null {
    const orders = (notice as Partial<AwayNotice>).orders;
    return Array.isArray(orders) && orders.length > 0 ? orders : null;
}

export const awayItemName = (i: AwayItem) => (i.name ? `${i.name} ${i.code}` : i.code);
/** 結果的文字；qty 由呼叫端決定怎麼遮蔽 */
export function awayItemResult(i: AwayItem, qty: string): string {
    return `${i.side}${i.kind === 'filled' ? `成交 ${qty} ${i.unit}${i.partial ? '（部分成交）' : ''}` : ` ${qty} ${i.unit} 被拒`}`;
}
export const awayItemText = (i: AwayItem, qty: string) => `${awayItemName(i)} ${awayItemResult(i, qty)}`;

export const AWAY_PARTIAL_NOTE = '部分委託還沒讀到，可能還有其他變動';
/** 有券商還沒接上：先整理讀到的，等它讀完再補 */
export const awayWaitNote = (brokers: string) => `${brokers}的委託還沒讀到，可能還有其他變動，讀到後會再通知`;
/** 等太久還是沒讀到：直接說不知道，不當成沒有變動 */
export const awayUnreadNotice = (brokers: string): AppNotice => ({
    kind: 'info',
    title: `離開期間：${brokers}的委託還沒讀到`,
    body: '有沒有成交或被拒還不知道，請到委託頁按「更新」確認。',
});

/** 委託一直沒有全部讀到（例如玉山登入過期）：分不出是哪個券商，整理不出任何結果，直接說 */
export const awayIncompleteNotice = (hasEsun: boolean): AppNotice => ({
    kind: 'info',
    title: '離開期間：委託沒有全部讀到',
    body: `部分券商的委託讀不到，有沒有成交或被拒還不知道。請到委託頁按「更新」確認${hasEsun ? '；還是讀不到時，請到帳戶頁的「連線」按「重新檢查玉山」查看登入狀態' : ''}。`,
});

/** 整理成一則通知；沒有內容回 null。note：委託沒有全部讀到時的說明 */
export function awayNotice(items: readonly AwayItem[], note?: string): AwayNotice | null {
    if (items.length === 0) return null;
    const rejected = items.filter(i => i.kind === 'rejected').length;
    const filled = items.length - rejected;
    const lines = items.slice(0, AWAY_LINES).map(i => awayItemText(i, secretMoney(i.quantity.toLocaleString('en-US'))));
    if (items.length > AWAY_LINES) lines.push(`等 ${items.length} 筆`);
    if (note) lines.push(note);
    return {
        kind: rejected > 0 ? 'err' : 'info',
        title: `離開期間：${[filled > 0 ? `${filled} 筆委託有成交` : '', rejected > 0 ? `${rejected} 筆被拒` : ''].filter(Boolean).join('、')}`,
        body: lines.join('\n'),
        orders: [...items],
        note,
    };
}

// ---- 點開明細 ----

export interface AwayView {
    items: AwayItem[];
}
let view: AwayView | null = null;
const viewListeners = new Set<() => void>();
function setView(next: AwayView | null) {
    view = next;
    viewListeners.forEach(l => l());
}
export const getAwayView = () => view;
export function subscribeAwayView(listener: () => void): () => void {
    viewListeners.add(listener);
    return () => { viewListeners.delete(listener); };
}
/** 打開離開期間的清單；只有一筆時直接開那筆委託的明細 */
export const openAwayView = (items: AwayItem[]) => setView({ items });
export const closeAwayView = () => { if (view) setView(null); };
