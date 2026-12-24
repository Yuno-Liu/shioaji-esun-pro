// src/mobile/components/order-detail-sheet.tsx — 委託明細面板（委託頁點委託列開啟；規格 §6.5 延伸）
//
// 介面：<OrderDetailSheet tradeId={string | null} onClose={() => void} />，由 routes/orders-page.tsx 掛載。
// - tradeId 是委託列識別 orderRowId(trade)：其他通路的委託可能共用 order.id，不能只用 order.id 查。
// - 資料：useTradingState().trades 依 tradeId 查詢（每次更新即時反映）；委託從清單消失時保留最後看到的內容。
// - 內容：完整欄位（狀態、價格、類別徽章、原始／成交／已取消／剩餘量、成交均價與進度、帳戶與路由、
//   委託時間與最後成交時間、書號與序號、券商訊息）、玉山中繼資料（預約、原始委託日期時間、可否刪）、
//   成交時間軸（status.deals：時間、價格、數量；玉山彙總成交另外標示）。
// - 成交時間用 order-fills 的 dealFillTs：玉山重新讀取後的逐筆成交只有委託時間，標示「券商未提供成交時間」，
//   不當成「最後成交」或時間軸的成交時間。
// - 改價／減量／刪單：只關閉本面板並以 openOrderAction(id, kind) 開啟既有的委託操作面板，
//   顯示規則（orderActionAvailability）、閘門與滑動確認全部沿用 order-action-sheet.tsx，這裡不呼叫任何 lib 交易函式。
//   其他通路的委託（isSharedOrder）不提供動作，顯示 SHARED_ORDER_REASON。
// - 「再下一筆」（reorder-action.tsx）：只開一般的下單面板並帶入欄位。委託已從清單消失（只剩最後看到的內容）時不提供。
// - 遮蔽金額：所有數量與券商訊息裡的數量以 ••••• 顯示；改價、減量、刪單在委託操作面板確認，那裡照實顯示。
//   可以釋放的委託（結果未確認）例外，照實顯示：使用者要拿數量到券商核對是哪一筆。
// - 「我已核對，釋放股數」（買單「不再計入」）：canReleaseOrder(trade) 時才在欄位上方出現（與 footer 的刪單隔開）；
//   兩段確認同桌面 ReleaseOrderButton。只呼叫 releaseUnconfirmedOrder（本機可賣股數計算），不送出也不刪除委託。
// - 版面（設計規格 §7.6）：large 面板；標頭（方向膠囊、商品＝名稱為主代碼為次、狀態；標題「委託明細 名稱 代碼」）＋GroupedSection 欄位＋成交時間軸（圓點＋細線，純 CSS）；
//   改價／減量／刪單在固定 footer。欄位文字與 testid 不變。

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useEsunOrderMeta } from '../../lib/esun/account-details';
import { maskMoney, usePrivacyMode, usePrivacyMoney } from '../../lib/privacy';
import { bookNo, isSharedOrder, orderRowId, SHARED_ORDER_REASON } from '../../lib/shared-order';
import { canReleaseOrder, releaseUnconfirmedOrder, useTradingState } from '../../lib/trading-state';
import type { AccountedTrade, Trade } from '../../lib/types/order';
import { fmtInt, fmtPrice } from '../../lib/utils/format';
import { remainingWorkingOrderQuantity } from '../../lib/working-order-quantity';
import { instrumentText } from '../lib/contract-names';
import { maskBrokerMessage } from '../lib/mask-quantity';
import { openOrderAction, type OrderActionKind } from '../lib/mobile-store';
import { dealFillTs, dealTimeline, esunCancellableText, fillProgress, isAggregateDeal, lastDealFillTs, missingDealQuantity } from '../lib/order-fills';
import * as styles from '../styles/orders.css';
import { GroupedSection } from '../ui/grouped';
import { InlineNote } from '../ui/inline-note';
import { mobileAccountLabel } from './account-switch-sheet';
import { BottomSheet, SheetFooter } from './bottom-sheet';
import {
    avgFillText,
    esunReservationText,
    FillBar,
    findTradeRow,
    isWorkingTrade,
    orderActionAvailability,
    OrderBadges,
    orderMessageText,
    orderPriceText,
    orderStatusText,
    orderTimeText,
    orderUnitOf,
    tradeAccountOf,
    TradeInstrument,
    useTradeName,
} from './order-action-sheet';
import { ReorderAction } from './reorder-action';
import { routeBadgeText, useRowRoute } from './route-badge';

export const ORDER_DETAIL_TEXT = {
    notFound: '找不到這筆委託，請到委託頁按「更新」後再試',
    noDeals: '尚無成交',
    gone: '此委託沒有未成交數量，無法改價、減量或刪單',
    release: '更新委託後仍沒有結果。請先到券商確認這筆沒有成立再按；只改本機的可賣股數計算，不會送出也不會刪除委託。',
} as const;

export interface OrderDetailSheetProps {
    /** 委託列識別 orderRowId(trade)；null＝關閉 */
    tradeId: string | null;
    onClose: () => void;
}

/** 最後成交時間（秒或毫秒）；沒有成交或券商未提供成交時間回 0 */
export function lastDealTs(trade: Trade): number {
    return lastDealFillTs(trade);
}

/** 第一次按之後這麼久沒有再按就還原 */
export const RELEASE_CONFIRM_MS = 4_000;
/** 第一次按之後這麼久內的點擊不算（連點） */
export const RELEASE_GUARD_MS = 400;

/** 結果未確認的委託：使用者到券商核對後放開它佔的股數（兩段確認，同桌面 ReleaseOrderButton） */
function ReleaseOrder({ trade }: { trade: AccountedTrade }) {
    const [armedAt, setArmedAt] = useState(0);
    useEffect(() => {
        if (!armedAt) return;
        const timer = setTimeout(() => setArmedAt(0), RELEASE_CONFIRM_MS);
        return () => clearTimeout(timer);
    }, [armedAt]);
    const sell = trade.order.action === 'Sell';
    const press = () => {
        if (!armedAt) setArmedAt(Date.now());
        else if (Date.now() - armedAt >= RELEASE_GUARD_MS) {
            setArmedAt(0);
            releaseUnconfirmedOrder(trade);
        }
    };
    return (
        <>
            <InlineNote tone='warn' testId='detail-release-note'>{ORDER_DETAIL_TEXT.release}</InlineNote>
            <button type='button' className={styles.detailAction.neutral} data-testid='detail-release-button' data-armed={armedAt > 0} onClick={press}>
                {armedAt ? (sell ? '再按一次釋放' : '再按一次確認') : sell ? '我已核對，釋放股數' : '我已核對，不再計入'}
            </button>
        </>
    );
}

export function OrderDetailSheet({ tradeId, onClose }: OrderDetailSheetProps) {
    const { trades, queries } = useTradingState();
    const found = tradeId ? findTradeRow(trades, tradeId) : null;
    const lastSeen = useRef<Trade | null>(null);
    if (found) lastSeen.current = found;
    const trade = found ?? (tradeId && lastSeen.current && orderRowId(lastSeen.current) === tradeId ? lastSeen.current : null);
    const name = useTradeName(trade);
    const title = trade ? `委託明細 ${instrumentText(trade.contract.code, name)}` : '委託明細';
    return (
        <BottomSheet open={tradeId !== null} onClose={onClose} title={title} detent='large' testId='order-detail-sheet'>
            {tradeId !== null && (trade
                ? <DetailBody trade={trade} listed={found !== null} working={!!found && isWorkingTrade(found)} releasable={found && canReleaseOrder(found) ? found : null} ordersError={queries?.orders?.error} onClose={onClose} />
                : <InlineNote tone='warn' role='status'>{ORDER_DETAIL_TEXT.notFound}</InlineNote>)}
        </BottomSheet>
    );
}

function DetailBody({ trade, listed, working, releasable, ordersError, onClose }: {
    trade: Trade;
    /** 還在清單中（不是最後看到的舊內容） */
    listed: boolean;
    working: boolean;
    /** 清單中目前可釋放的委託列；null＝不提供 */
    releasable: AccountedTrade | null;
    /** 委託頁目前的待對帳訊息 */
    ordersError?: string | null;
    onClose: () => void;
}) {
    const meta = useEsunOrderMeta(trade);
    const priv = usePrivacyMode();
    const privMoney = usePrivacyMoney() && releasable === null; // 等使用者核對的委託照實顯示
    const qty = (n: number) => maskMoney(fmtInt(n), privMoney);
    const account = tradeAccountOf(trade);
    const route = useRowRoute(account); // 該筆委託帳戶自己的環境
    const unit = orderUnitOf(trade);
    const progress = fillProgress(trade);
    const remaining = remainingWorkingOrderQuantity(trade);
    const avg = avgFillText(trade);
    const message = orderMessageText(trade);
    const avail = orderActionAvailability(trade, meta);
    const id = orderRowId(trade);
    const modified = trade.status.modified_price > 0 && Math.abs(trade.status.modified_price - trade.order.price) > 1e-9;
    const orderTime = orderTimeText(trade.status.order_ts);
    const lastTs = lastDealTs(trade);
    const timeline = dealTimeline(trade);
    const missing = missingDealQuantity(trade);
    const lastDealText = lastTs > 0 ? orderTimeText(lastTs) : timeline.length > 0 ? '券商未提供成交時間' : '—';
    const reservation = esunReservationText(meta);

    const act = (kind: OrderActionKind) => {
        onClose();
        openOrderAction(id, kind);
    };

    // 明細欄位（ValueRow 外觀；值可換行，帳戶與券商訊息等長字串不撐破版面）；testId 在值元素上，文字恰為值
    const field = (term: string, value: ReactNode, testId?: string) => (
        <div className={styles.detailRow}>
            <span className={styles.detailTerm}>{term}</span>
            <span className={styles.detailValue} data-testid={testId}>{value}</span>
        </div>
    );

    return (
        <div className={styles.sheetBody} data-testid='order-detail-body'>
            <div className={styles.detailHead}>
                <span className={styles.side[trade.order.action === 'Buy' ? 'Buy' : 'Sell']}>{trade.order.action === 'Buy' ? '買進' : '賣出'}</span>
                <TradeInstrument trade={trade} testId='detail-instrument' />
                <span className={styles.status}>{orderStatusText(trade, privMoney)}</span>
            </div>

            {releasable && <ReleaseOrder key={id} trade={releasable} />}

            <GroupedSection header='委託'>
                {field('類別', <OrderBadges trade={trade} />)}
                {field('委託價', <>{orderPriceText(trade)}{modified ? `（原 ${fmtPrice(trade.order.price)}）` : ''}</>, 'detail-price')}
                {field('原始委託', `${qty(progress.original)} ${unit}`, 'detail-original')}
                {field('已成交', `${qty(progress.filled)} ${unit}`, 'detail-filled')}
                {field('已取消', `${qty(progress.cancelled)} ${unit}`, 'detail-cancelled')}
                {field('剩餘', `${qty(remaining)} ${unit}`, 'detail-remaining')}
                {field('成交均價', avg ?? '—', 'detail-avg')}
                {field('成交進度', (
                    <span className={styles.detailProgress}>
                        <FillBar trade={trade} mask={privMoney} />
                        <span className={styles.sub}>{qty(progress.filled)}／{qty(progress.effective)} {unit}</span>
                    </span>
                ))}
            </GroupedSection>

            <GroupedSection header='帳戶與書號'>
                {field('帳戶', `${route ? routeBadgeText(route) : '帳戶未知'}${account ? ` · ${mobileAccountLabel(account, priv)}` : ''}`, 'detail-account')}
                {field('委託時間', orderTime || '—', 'detail-order-time')}
                {field('最後成交', lastDealText, 'detail-last-deal')}
                {field('書號', bookNo(trade.order) || '—', 'detail-ordno')}
                {field('序號', trade.order.seqno || '—', 'detail-seqno')}
                {message && field('訊息', <span className={styles.msg}>{maskBrokerMessage(message, privMoney)}</span>, 'detail-msg')}
            </GroupedSection>

            {meta && (
                <GroupedSection header='玉山委託資訊' testId='detail-esun'>
                    {field('預約', meta.reservation ? (reservation ?? '預約') + (meta.pendingReservation ? '（尚未進入盤中）' : '') : '否', 'detail-esun-reservation')}
                    {field('原始委託', [meta.orderDate, meta.orderTime].filter(Boolean).join(' ') || '—')}
                    {field('可否刪', esunCancellableText(meta.cancellable), 'detail-esun-cancellable')}
                </GroupedSection>
            )}

            <GroupedSection header='成交時間軸'>
                <ol className={styles.timeline} data-testid='detail-timeline'>
                    <li className={styles.timelineItem}>
                        <span className={styles.timelineTime}>{orderTime || '—'}</span>
                        <span>委託 {orderPriceText(trade)} × {qty(progress.original)} {unit}</span>
                    </li>
                    {timeline.map((d, i) => {
                        const aggregate = isAggregateDeal(trade, d);
                        const ts = dealFillTs(trade, d);
                        return (
                            <li key={`${d.seq}|${i}`} className={styles.timelineItem} data-testid='detail-deal'>
                                <span className={styles.timelineTime}>{ts > 0 ? orderTimeText(ts) || '—' : '—'}</span>
                                <span>成交 {fmtPrice(d.price)} × {qty(d.quantity)} {unit}</span>
                                {aggregate
                                    ? <span className={styles.sub}>（彙總，無逐筆時間）</span>
                                    : ts <= 0 && <span className={styles.sub}>（券商未提供成交時間）</span>}
                            </li>
                        );
                    })}
                </ol>
            </GroupedSection>
            {timeline.some(d => dealFillTs(trade, d) <= 0) && timeline.some(d => dealFillTs(trade, d) > 0) && (
                <p className={styles.sheetNote} data-testid='detail-timeline-note'>依成交時間排序；券商未提供成交時間的成交排在最後。</p>
            )}
            {timeline.length === 0 && missing === 0 && <p className={styles.sheetNote} data-testid='detail-no-deals'>{ORDER_DETAIL_TEXT.noDeals}</p>}
            {missing > 0 && (
                <p className={styles.sheetNote} data-testid='detail-missing'>另有 {qty(missing)} {unit} 成交，券商未提供逐筆明細</p>
            )}

            {/* 改價／減量／刪單：只關閉本面板並開委託操作面板（滑動確認在該面板內），這裡不呼叫任何 lib 交易函式 */}
            <SheetFooter>
                <div className={styles.footerStack}>
                    {working && isSharedOrder(trade) ? (
                        <InlineNote tone='warn' role='status' testId='detail-locked'>{SHARED_ORDER_REASON}</InlineNote>
                    ) : working ? (
                        <div className={styles.detailActions} role='group' aria-label='委託操作'>
                            {avail.price && (
                                <button type='button' className={styles.detailAction.neutral} data-testid='detail-price-button' onClick={() => act('price')}>改價</button>
                            )}
                            {avail.qty && (
                                <button type='button' className={styles.detailAction.neutral} data-testid='detail-qty-button' onClick={() => act('qty')}>減量</button>
                            )}
                            <button type='button' className={styles.detailAction.danger} data-testid='detail-cancel-button' onClick={() => act('cancel')}>刪單</button>
                        </div>
                    ) : (
                        <p className={styles.sheetNote} data-testid='detail-gone'>{ORDER_DETAIL_TEXT.gone}</p>
                    )}
                    {listed && <ReorderAction trade={trade} ordersError={ordersError} onClose={onClose} />}
                </div>
            </SheetFooter>
        </div>
    );
}
