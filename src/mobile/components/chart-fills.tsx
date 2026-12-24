// src/mobile/components/chart-fills.tsx — 交易圖表上「我的成交」標記（葉節點：交易狀態更新只重繪這裡，不重繪圖表）
//
// - 投影與繪製沿用桌面的 useChartFills（成交對到 K 棒、換月、僅畫已確認的委託快照）；只呈現已有的成交，不查詢、不下單。
// - 由 TradeChart 以 key={chartGen} 掛載：hook 只在掛載時把圖層接到序列，圖表重建（換商品、週期、配色）時要跟著重掛。
// - 帳戶範圍：同市場全部可交易帳戶，和圖上的委託線一致。
// - 待對帳、連線未就緒、成交明細缺漏時不畫未確認的成交（保留上次確認的淡色標記）並說明原因。
// - 點選或長按的那一根附近有成交時，在圖例列出方向、數量、價格。

import { useMemo, useSyncExternalStore, type RefObject } from 'react';
import type { IChartApi, ISeriesApi, SeriesType, UTCTimestamp } from 'lightweight-charts';
import { useChartFills } from '../../hooks/use-chart-fills';
import { useTradingLive } from '../../hooks/use-stream';
import { useAccounts } from '../../lib/account-store';
import { canTrade } from '../../lib/account-tradable';
import { usePrivacyMoney } from '../../lib/privacy';
import { currentProtectionEnv } from '../../lib/protection-env';
import { subscribeServerInfo } from '../../lib/server-info-store';
import type { SessionKind } from '../../lib/intraday-session';
import type { ChartColors } from '../../lib/theme-store';
import { useTradingState } from '../../lib/trading-state';
import type { ContractInfo } from '../../lib/types/contract';
import { tickDecimals, tickSizeFor } from '../../lib/utils/ticksize';
import { fillDetail, fillsNear, tradedToday, type BarStore } from '../lib/chart-fill-view';
import { readoutTime, type ReadoutStore } from '../lib/chart-readout';
import * as cs from '../styles/chart.css';
import * as styles from '../styles/trade.css';

/** useChartFills 只用到序列的這兩個方法 */
export type FillSeries = Pick<ISeriesApi<SeriesType>, 'attachPrimitive' | 'detachPrimitive'>;

export interface ChartFillsProps {
    chartRef: RefObject<IChartApi | null>;
    seriesRef: RefObject<FillSeries | null>;
    bars: BarStore;
    readout: ReadoutStore;
    contract: ContractInfo;
    market: 'S' | 'F';
    minutes: number;
    /** N 分 K 從開盤起算時的時段種類（同圖表的分桶）；null＝整點對齊 */
    anchorKind: SessionKind | null;
    /** 圖上只有日盤：夜盤的成交沒有 K 棒可標 */
    dayOnly?: boolean;
    colors: ChartColors;
}

export function ChartFills({ chartRef, seriesRef, bars, readout, contract, market, minutes, anchorKind, dayOnly = false, colors }: ChartFillsProps) {
    const { trades, ordersSnapshotEnv, queries } = useTradingState();
    const live = useTradingLive();
    const env = useSyncExternalStore(subscribeServerInfo, currentProtectionEnv);
    const { accounts } = useAccounts();
    const privMoney = usePrivacyMoney();
    const scope = useMemo(() => accounts.filter(a => canTrade(a) && a.account_type === market), [accounts, market]);
    const snapshot = useSyncExternalStore(bars.subscribe, bars.get, bars.get);
    const point = useSyncExternalStore(readout.subscribe, readout.get, readout.get);
    const reconcile = queries.orders.needsReconcile;
    const ready = live && !!env && ordersSnapshotEnv === env && !reconcile;
    const priceDecimals = useMemo(() => (price: number) => tickDecimals(tickSizeFor(contract, price)), [contract]);
    const view = useChartFills({
        chartRef, seriesRef: seriesRef as unknown as RefObject<ISeriesApi<'Candlestick'> | null>,
        trades, contract, account: undefined, accounts: scope,
        bars: snapshot.bars, dataVersion: snapshot.version, minutes, anchorKind, dayOnly, visible: true,
        ready, retain: true, env, context: `${contract.code}:${contract.target_code}|${minutes}|${anchorKind ?? 'clock'}|${dayOnly ? 'day' : 'all'}|${env}`,
        style: 'price', priceDecimals, up: colors.up, down: colors.down, labelBg: colors.labelBg,
    });
    const traded = useMemo(() => tradedToday(contract, trades), [contract, trades]);

    const near = point && view.fills.length > 0
        ? fillsNear(view.fills, point.at, time => chartRef.current?.timeScale().timeToCoordinate(time as UTCTimestamp) ?? null)
        : [];
    const detail = near.length > 0 ? fillDetail(contract, near, privMoney) : null;
    const confirmed = ready && !view.incomplete;
    const note = !confirmed
        ? `${reconcile || view.incomplete ? '待對帳' : '待確認'}${view.retained ? '（顯示上次確認的標記）' : ''}`
        : traded.untimed + view.unplaced.length > 0 ? `另 ${traded.untimed + view.unplaced.length} 筆不在圖上` : null;
    if (!traded.any && !view.retained) return null;
    return (
        <>
            {detail && (
                <div className={cs.readout} data-testid='chart-fill-detail'>
                    <span className={cs.fillPill}>
                        <span className={cs.readoutTime}>{`我的成交 ${readoutTime(near[0]!.time, minutes >= 1440)}`}</span>
                        {detail.rows.map(r => <span key={r.key} className={`${cs.readoutPrice} ${styles.dirText[r.action === 'Buy' ? 'up' : 'down']}`}>{r.text}</span>)}
                        {detail.more > 0 && <span className={cs.readoutTime}>{`等 ${detail.more} 筆`}</span>}
                    </span>
                </div>
            )}
            <span className={cs.legendItem} data-testid='chart-fill-legend'>
                <span className={cs.legendName}>{dayOnly ? '我的成交（僅日盤）' : '我的成交'}</span>
                {confirmed && <span className={cs.legendValue}>{` ${view.fills.length} 筆`}</span>}
                {note && <span>{` ${note}`}</span>}
            </span>
        </>
    );
}
