// src/mobile/components/us/us-panel.tsx — 美股交易頁的 panel 插槽（唯讀；第 3 期，延遲載入，美股交易頁 chunk）
//
// 分頁只有「最佳一檔｜明細」：一檔一直掛著；明細第一次切入才掛載，切走只隱藏（同台股）。
// 同列右側：非交易時段徽章（盤前／盤後／夜盤／休市；屬於目前時鐘時段的資料 session 優先，否則看時鐘）。
// 分頁上方：行情狀態說明（use-us-feed-status）——
//   unsupported「這個伺服器版本沒有美股歷史行情」＋「重新載入頁面」（黏著狀態，沒有其他重設方式）；
//   no-data「未收到美股行情：這個帳號或環境可能沒有美股行情」＋「重試」；快照是因每日查詢流量用完才沒有的，改顯示流量說明；
//   subscribe-failed「美股即時行情訂閱失敗，目前顯示快照（快照 HH:MM 美東）」＋「重試」。
//   重試＝重新 retain（use-us-feed-status）＋強制重抓快照。
// 手機規格 S1：沒有任何下單入口；一檔格不可點。

import { useCallback, useSyncExternalStore } from 'react';
import { useUsMarketClock } from '../../../hooks/use-us-market-clock';
import { isQuotaUsedText } from '../../../lib/quote-quota';
import type { ContractInfo } from '../../../lib/types/contract';
import { getUsTickMeta, nyDateTime, subscribeUsSessionTicks } from '../../../lib/us/us-quotes';
import { US_FEED_TEXT, usSessionBadgeOf, useUsFeedStatus, useUsSnapStatus } from '../../hooks/use-us-feed-status';
import * as trade from '../../styles/trade.css';
import { InlineNote } from '../../ui/inline-note';
import { Segmented } from '../../ui/segmented';
import { useStepTab } from '../symbol-nav';
import { UsBestQuote } from './us-best-quote';
import { UsTickList } from './us-tick-list';
import * as styles from './us-panel.css';

type UsPanelKey = 'book' | 'ticks';
const PANEL_ITEMS = [
    { value: 'book', label: '最佳一檔', testId: 'us-panel-book' },
    { value: 'ticks', label: '明細', testId: 'us-panel-ticks' },
] as const;

/** 快照時間「HH:MM 美東」；沒有時間回 null */
export function usSnapTimeLabel(tsMs: number | null | undefined): string | null {
    if (!tsMs) return null;
    const { time } = nyDateTime(tsMs * 1000);
    return time ? `${time.slice(0, 5)} 美東` : null;
}

const reloadPage = () => { window.location.reload(); };

export interface UsPanelProps {
    /** 美股商品鍵（US:AAPL） */
    quoteKey: string;
    contract: ContractInfo;
}

export function UsPanel({ quoteKey, contract }: UsPanelProps) {
    const [panel, setPanel] = useStepTab<UsPanelKey>('us', quoteKey, 'book');
    const snap = useUsSnapStatus(contract);
    const feed = useUsFeedStatus(quoteKey, snap.status);
    const clock = useUsMarketClock();
    // 直接讀徽章（字串）：逐筆成交只有徽章變了才重繪
    const badge = useSyncExternalStore(
        useCallback((l: () => void) => subscribeUsSessionTicks(quoteKey, l), [quoteKey]),
        () => usSessionBadgeOf(getUsTickMeta(quoteKey), snap.row, clock),
    );
    const { retry: retryFeed } = feed;
    const { retry: retrySnap } = snap;
    const onRetry = useCallback(() => { retryFeed(); retrySnap(); }, [retryFeed, retrySnap]);
    const snapTime = usSnapTimeLabel(snap.row?.ts);

    return (
        <div data-testid='us-panel' data-feed-status={feed.status}>
            {feed.status === 'unsupported' && (
                <div className={styles.notes}>
                    <InlineNote tone='warn' role='status' testId='us-feed-unsupported' action={{ label: '重新載入頁面', onClick: reloadPage, testId: 'us-feed-reload' }}>
                        {US_FEED_TEXT.unsupported}
                    </InlineNote>
                </div>
            )}
            {feed.status === 'no-data' && (
                <div className={styles.notes}>
                    <InlineNote tone='warn' role='status' testId='us-feed-no-data' action={{ label: '重試', onClick: onRetry, testId: 'us-feed-retry' }}>
                        {isQuotaUsedText(snap.quota) ? snap.quota : US_FEED_TEXT.noData}
                    </InlineNote>
                </div>
            )}
            {feed.status === 'subscribe-failed' && (
                <div className={styles.notes}>
                    <InlineNote tone='warn' role='status' testId='us-feed-subscribe-failed' action={{ label: '重試', onClick: onRetry, testId: 'us-feed-retry' }}>
                        {US_FEED_TEXT.subscribeFailed}{snapTime ? `（快照 ${snapTime}）` : ''}
                    </InlineNote>
                </div>
            )}
            <div className={trade.panelRow}>
                <div className={trade.panelTabs}>
                    <Segmented<UsPanelKey> items={PANEL_ITEMS} value={panel} onChange={setPanel} semantics='tabs' ariaLabel='最佳一檔與明細' size='compact' />
                </div>
                {badge && <span className={trade.badge} data-testid='us-session-badge'>{badge}</span>}
            </div>
            {panel === 'book' && <UsBestQuote quoteKey={quoteKey} contract={contract} />}
            <UsTickList quoteKey={quoteKey} contract={contract} active={panel === 'ticks'} />
        </div>
    );
}
