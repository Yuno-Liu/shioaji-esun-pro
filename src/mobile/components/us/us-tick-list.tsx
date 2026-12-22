// src/mobile/components/us/us-tick-list.tsx — 美股成交明細（唯讀；延遲載入，美股交易頁 chunk）
//
// 台股 tick-list.tsx 不動；美股另寫，資料轉接全部用上游 lib/us/us-tape：
// - 歷史：loadUsTapeHistory(contract, 50, 成交種類)（最近一個有成交的美東交易日的最後 50 筆）→ usTapeRowsFromHistory。
// - 即時：subscribeUsSessionTicks（每筆成交的通知，帶微秒時間與內外盤；行情 store 會合併相近的多筆，不能拿來列明細）
//   → usTapeRowFromMeta，以 usTapeRowShown 依目前的成交種類（us-tick-prefs）過濾。
// - 合併：mergeUsTape（同價同量、時間差 ≤1 µs 視為同一筆）；跨日以 usTapeDayBreaks 插入日期列（第一列不是美東今天也標）。
// - 時間顯示美東 HH:MM:SS；量的單位是股。
// 效能同台股明細：100ms 合併重繪；第一次 active 才掛載，之後切走只隱藏（不卸載、不重抓歷史）；
// 隱藏中（切到別的分頁或頁面在背景 document.hidden）新成交只累積在 ref，不 setState，回來時一次寫入。
// 歷史丟 UsHistoryUnavailable（舊 sidecar）：說明「這個伺服器版本沒有美股歷史行情」，只列開啟後的逐筆。
// 每日查詢流量用完：同台股明細，顯示流量說明，恢復後自動重查一次。

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { confirmEmpty, noRows, quotaMessage, useReloadAfterQuotaReset } from '../../../lib/quote-quota';
import { retainQuote } from '../../../lib/quote-ownership';
import type { ContractInfo } from '../../../lib/types/contract';
import { fmtUsPrice } from '../../../lib/us/decimal';
import { isUsHistoryUnavailable, nyDateStr } from '../../../lib/us/us-history';
import { getUsTickMeta, subscribeUsSessionTicks } from '../../../lib/us/us-quotes';
import { loadUsTapeHistory, mergeUsTape, usTapeDayBreaks, usTapeRowFromMeta, usTapeRowShown, usTapeRowsFromHistory, type TapeRow } from '../../../lib/us/us-tape';
import { useUsTickDetail } from '../../../lib/us/us-tick-prefs';
import { fmtInt } from '../../lib/num-format';
import * as trade from '../../styles/trade.css';
import { InlineNote } from '../../ui/inline-note';
import { Skeleton } from '../../ui/skeleton';
import { US_FEED_TEXT } from '../../hooks/use-us-feed-status';
import * as styles from './us-panel.css';

export const US_TICK_HISTORY_COUNT = 50;
export const US_TICK_LIST_MAX = 200;
export const US_TICK_LIST_FLUSH_MS = 100;

const SIDE_TEXT: Record<number, string> = { 1: '外', 2: '內' };

type LoadStatus = 'loading' | 'ready' | 'error' | 'unavailable';

/** 明細列的 HH:MM:SS（列的 time 是 HH:MM:SS.ffffff） */
export const usTickHms = (time: string) => time.slice(0, 8);

const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

const UsTickRowItem = memo(function UsTickRowItem({ r, isNew }: { r: TapeRow; isNew: boolean }) {
    const tone = r.tick_type === 1 ? 'up' : r.tick_type === 2 ? 'down' : 'flat';
    return (
        <li className={isNew ? trade.tickRowNew : trade.tickRow} data-testid='us-tick-row'>
            <span className={trade.tickTime}>{usTickHms(r.time)}</span>
            <span className={`${trade.tickNum} ${trade.tickPrice} ${trade.dirText[tone]}`}>{fmtUsPrice(r.close)}</span>
            <span className={trade.tickNum}>{fmtInt(r.volume)}</span>
            <span className={`${trade.tickSide} ${trade.dirText[tone]}`}>{SIDE_TEXT[r.tick_type] ?? ''}</span>
        </li>
    );
});

export interface UsTickListProps {
    /** 美股商品鍵（US:AAPL） */
    quoteKey: string;
    contract: ContractInfo;
    /** 目前是否顯示中：第一次為 true 才掛載，之後 false 只隱藏（預設 true） */
    active?: boolean;
}

/** 第一次 active 才掛載明細；之後切走只隱藏 */
export const UsTickList = memo(function UsTickList({ quoteKey, contract, active = true }: UsTickListProps) {
    const [seen, setSeen] = useState(active);
    if (active && !seen) setSeen(true);
    if (!seen) return null;
    return <UsTickListBody quoteKey={quoteKey} contract={contract} active={active} />;
});

interface PendingBuffer {
    /** 尚未寫入畫面的即時列（舊→新） */
    live: TapeRow[];
    /** 尚未寫入畫面的歷史列（新→舊） */
    history: TapeRow[] | null;
    status: LoadStatus | null;
    /** 隨 status 'error' 寫入：流量造成的空結果的說明 */
    quota: string | null;
    timer: ReturnType<typeof setTimeout> | null;
}

function UsTickListBody({ quoteKey, contract, active }: Required<UsTickListProps>) {
    const [rows, setRows] = useState<TapeRow[]>([]);
    const [status, setStatus] = useState<LoadStatus>('loading');
    const [quota, setQuota] = useState<string | null>(null);
    const [retry, setRetry] = useState(0);
    const buf = useRef<PendingBuffer>({ live: [], history: null, status: null, quota: null, timer: null });
    const activeRef = useRef(active);
    activeRef.current = active;
    const contractRef = useRef(contract);
    contractRef.current = contract;
    // 歷史與即時用同一個成交種類；即時列依目前設定過濾（listener 不隨設定重掛）
    const detail = useUsTickDetail();
    const detailRef = useRef(detail);
    detailRef.current = detail;

    const commit = useCallback(() => {
        const b = buf.current;
        if (b.timer !== null) {
            clearTimeout(b.timer);
            b.timer = null;
        }
        const newestFirst = b.live.slice(-US_TICK_LIST_MAX).reverse();
        const history = b.history;
        const next = b.status;
        b.live = [];
        b.history = null;
        b.status = null;
        if (newestFirst.length || history) {
            setRows(prev => {
                const withLive = newestFirst.length ? [...newestFirst, ...prev].slice(0, US_TICK_LIST_MAX) : prev;
                // 歷史回來：畫面上的列（即時列，重試時也含舊的歷史列）與新歷史去重（±1 µs）、依時間新到舊
                return history ? mergeUsTape(withLive, history, US_TICK_LIST_MAX) : withLive;
            });
        }
        if (next) {
            setStatus(next);
            setQuota(next === 'error' ? b.quota : null);
        }
    }, []);

    /** 顯示中才排程重繪（切走或頁面在背景時只累積） */
    const schedule = useCallback(() => {
        const b = buf.current;
        if (activeRef.current && !pageHidden() && b.timer === null) b.timer = setTimeout(commit, US_TICK_LIST_FLUSH_MS);
    }, [commit]);

    // 即時成交：只在商品改變時重新訂閱
    useEffect(() => {
        const b = buf.current;
        b.live = [];
        b.history = null;
        b.status = null;
        setRows(prev => (prev.length ? [] : prev));
        // 頁首 useQuote 已持有訂閱；這裡同台股明細再 retain 一份 Tick（計數，不重複送出）
        const release = retainQuote(contractRef.current, 'Tick');
        const off = subscribeUsSessionTicks(quoteKey, () => {
            const meta = getUsTickMeta(quoteKey);
            if (!meta || !(meta.volume > 0)) return;
            const row = usTapeRowFromMeta(meta);
            if (!usTapeRowShown(row, detailRef.current)) return;
            b.live.push(row);
            if (b.live.length > US_TICK_LIST_MAX * 2) b.live.splice(0, b.live.length - US_TICK_LIST_MAX);
            schedule();
        });
        return () => {
            off();
            release();
            if (b.timer !== null) {
                clearTimeout(b.timer);
                b.timer = null;
            }
        };
    }, [quoteKey, schedule]);

    // 歷史：商品、成交種類改變或按重試時讀取；成交種類改變時清掉畫面（兩種定義的列不混在一起，同桌面明細）
    const detailLoaded = useRef(detail);
    useEffect(() => {
        let cancelled = false;
        if (detailLoaded.current !== detail) {
            detailLoaded.current = detail;
            buf.current.live = [];
            setRows(prev => (prev.length ? [] : prev));
        }
        setStatus('loading');
        setQuota(null);
        confirmEmpty(loadUsTapeHistory(contractRef.current, US_TICK_HISTORY_COUNT, detail), noRows)
            .then(ticks => {
                if (cancelled) return;
                buf.current.history = usTapeRowsFromHistory(ticks, US_TICK_HISTORY_COUNT);
                buf.current.status = 'ready';
                if (activeRef.current && !pageHidden()) commit();
            })
            .catch(e => {
                if (cancelled) return;
                buf.current.status = isUsHistoryUnavailable(e) ? 'unavailable' : 'error';
                buf.current.quota = quotaMessage(e);
                if (activeRef.current && !pageHidden()) commit();
            });
        return () => { cancelled = true; };
    }, [quoteKey, detail, retry, commit]);

    // 切回來：繪製前一次寫入隱藏期間累積的列；切走：取消已排程的重繪
    useLayoutEffect(() => {
        if (active && !pageHidden()) {
            commit();
            return;
        }
        const b = buf.current;
        if (b.timer !== null) {
            clearTimeout(b.timer);
            b.timer = null;
        }
    }, [active, commit]);

    // 頁面回到前景：一次寫入背景期間累積的列；進背景：取消已排程的重繪
    useEffect(() => {
        if (typeof document === 'undefined') return;
        const onVisibility = () => {
            if (!pageHidden()) {
                if (activeRef.current) commit();
                return;
            }
            const b = buf.current;
            if (b.timer !== null) {
                clearTimeout(b.timer);
                b.timer = null;
            }
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, [commit]);

    const onRetry = useCallback(() => setRetry(n => n + 1), []);
    useReloadAfterQuotaReset(quota, onRetry);
    const breaks = usTapeDayBreaks(rows, nyDateStr());
    return (
        <div data-testid='us-tick-list' hidden={!active}>
            {status === 'unavailable' && (
                <InlineNote tone='info' role='status' testId='us-tick-unavailable'>
                    {US_FEED_TEXT.unsupported}，只列開啟後的逐筆
                </InlineNote>
            )}
            {status === 'error' && quota && (
                <InlineNote tone='warn' role='status' testId='us-tick-quota' action={{ label: '重試', onClick: onRetry, testId: 'us-tick-retry' }}>{quota}</InlineNote>
            )}
            {status === 'error' && !quota && rows.length === 0 && (
                <p className={trade.emptyText} role='alert' data-testid='us-tick-error'>
                    明細載入失敗　<button type='button' className={trade.toggle} onClick={onRetry} data-testid='us-tick-retry'>重試</button>
                </p>
            )}
            {status === 'error' && !quota && rows.length > 0 && (
                <InlineNote tone='warn' role='status' testId='us-tick-history-error' action={{ label: '重試', onClick: onRetry, testId: 'us-tick-retry' }}>
                    較早的明細載入失敗
                </InlineNote>
            )}
            {status === 'loading' && rows.length === 0 && <Skeleton label='載入中…' rows={5} testId='us-tick-loading' />}
            {(status === 'ready' || status === 'unavailable') && rows.length === 0 && <p className={trade.emptyText} data-testid='us-tick-empty'>尚無成交資料</p>}
            {rows.length > 0 && (
                <div className={trade.tickHead} aria-hidden='true'>
                    <span>時間（美東）</span>
                    <span className={trade.tickNum}>成交價</span>
                    <span className={trade.tickNum}>單量（股）</span>
                    <span className={trade.tickSide}>內外</span>
                </div>
            )}
            <ul className={trade.tickList} aria-label='逐筆明細（時間：美東；量：股）'>
                {rows.map((r, i) => {
                    const day = breaks.get(i);
                    return day
                        ? [
                            <li key={`d${r.id}`} className={styles.dayRow} data-testid='us-tick-day'>{day}</li>,
                            <UsTickRowItem key={r.id} r={r} isNew={i === 0} />,
                        ]
                        : <UsTickRowItem key={r.id} r={r} isNew={i === 0} />;
                })}
            </ul>
        </div>
    );
}
