// src/mobile/components/derivs/deriv-parts.tsx — 股期、權證兩部分共用的小零件（延遲載入的面板內）

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getCachedContract } from '../../../lib/contracts-cache';
import { isQuotaUsedText, quotaMessage, useReloadAfterQuotaReset } from '../../../lib/quote-quota';
import type { ContractInfo } from '../../../lib/types/contract';
import { changeAbsText } from '../../lib/chart-readout';
import { closeDerivSheet } from '../../lib/deriv-link';
import type { PriceView, Trade } from '../../lib/deriv-prices';
import { inSession } from '../../lib/deriv-sessions';
import { navigate } from '../../lib/hash-router';
import { formatQuotePrice } from '../../lib/num-format';
import { closeSettled, type FeedState, type SnapshotFeed } from '../../lib/snapshot-feed';
import { rememberSymbolList, type SymbolEntry } from '../../lib/symbol-list';
import { taipeiClock } from '../../lib/taipei-clock';
import * as s from '../../styles/derivs.css';
import * as ms from '../../styles/market-signals.css';
import { InlineNote } from '../../ui/inline-note';

export interface PartProps {
    /** 標的股票 */
    contract: ContractInfo;
    feed: SnapshotFeed;
}

export const useFeed = (feed: SnapshotFeed): FeedState => useSyncExternalStore(feed.subscribe, feed.getState, feed.getState);

/** 合約資料：已經讀過的直接用；失敗不自動重試 */
export function useLoaded<T>(peek: () => T | undefined, load: () => Promise<T>): { data: T | undefined; error: string | null; retry: () => void } {
    const [state, setState] = useState<{ data?: T; error: string | null }>(() => ({ data: peek(), error: null }));
    const [attempt, setAttempt] = useState(0);
    const has = state.data !== undefined;
    useEffect(() => {
        if (has) return undefined;
        let alive = true;
        load().then(data => { if (alive) setState({ data, error: null }); }, (e: unknown) => { if (alive) setState({ error: quotaMessage(e) ?? '清單讀取失敗' }); });
        return () => { alive = false; };
    }, [has, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
    const retry = useCallback(() => {
        setState({ error: null });
        setAttempt(n => n + 1);
    }, []);
    useReloadAfterQuotaReset(state.error, retry);
    return { data: state.data, error: state.error, retry };
}

export function LoadFailed({ error, retry, testId }: { error: string; retry: () => void; testId: string }) {
    return <InlineNote tone='warn' role='alert' action={{ label: '重試', onClick: retry, testId: `${testId}-retry` }} testId={testId}>{`${error}。`}</InlineNote>;
}

export const monthDay = (day: string): string => day.slice(5).replace('-', '/');

export const signed = (v: number, digits: number): string => {
    const text = Number(Math.abs(v).toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits });
    return `${text === '0' ? '' : v > 0 ? '+' : '−'}${text}`;
};
const toneOf = (v: number | null) => (v === null || v === 0 ? 'flat' : v > 0 ? 'up' : 'down');

/** 沒有價格的原因 */
function noPriceText(view: PriceView, day: string | null, today: string, failed: boolean): string {
    switch (view.kind) {
        case 'missing': return '沒有查到';
        case 'unsure': return '成交時間不明';
        case 'none': return day === null ? '還沒有成交' : day === today ? '今天沒有成交' : `${monthDay(day)} 沒有成交`;
        default: return failed ? '—' : '查詢中…';
    }
}

export function PriceText({ contract, view, day, today, failed }: { contract: ContractInfo; view: PriceView; day: string | null; today: string; failed: boolean }) {
    return view.kind === 'trade'
        ? <span className={ms.price} data-testid='deriv-price'>{formatQuotePrice(contract, view.trade.price)}</span>
        : <span className={s.noPrice} data-testid='deriv-price' data-kind={view.kind}>{noPriceText(view, day, today, failed)}</span>;
}

export function ChangeText({ contract, trade }: { contract: ContractInfo; trade: Trade | null }) {
    if (!trade || trade.change === null || trade.pct === null) return null;
    const arrow = trade.change > 0 ? '▲' : trade.change < 0 ? '▼' : '';
    return (
        <span className={ms.change[toneOf(trade.change)]} data-testid='deriv-change'>
            {`${arrow}${changeAbsText(contract, trade.price, trade.change) ?? '—'} (${trade.pct > 0 ? '+' : ''}${trade.pct.toFixed(2)}%)`}
        </span>
    );
}

/** 查詢時間、失敗與「不是今天的資料」。note：夜盤的說明，有的時候取代「不是今天的資料」 */
export function FeedStatus({ feed, state, contract, seconds, day, today, note }: { feed: SnapshotFeed; state: FeedState; contract: ContractInfo; seconds: number; day: string | null; today: string; note?: string | null }) {
    const { error, askedAt } = state;
    const pace = inSession(contract, Date.now()) ? `每 ${seconds} 秒更新` : askedAt !== null && !closeSettled(contract, askedAt) ? '已收盤，稍後再查一次收盤價' : '非交易時間不更新';
    useReloadAfterQuotaReset(error, feed.retry);
    return (
        <>
            {note ? <InlineNote tone='info' role='status' testId='deriv-night'>{note}</InlineNote> : day !== null && day !== today ? (
                <InlineNote tone='info' role='status' testId='deriv-old-day'>{`今天（${monthDay(today)}）還沒有成交資料，下面是 ${monthDay(day)} 的。`}</InlineNote>
            ) : null}
            {error ? (
                <InlineNote tone='warn' role='status' action={isQuotaUsedText(error) ? undefined : { label: '重試', onClick: feed.retry, testId: 'deriv-feed-retry' }} testId='deriv-feed-error'>
                    {`${error}。${askedAt === null ? '' : `下面的價格停在 ${taipeiClock(askedAt)}。`}`}
                </InlineNote>
            ) : askedAt === null ? <p className={s.line} role='status'>行情查詢中…</p> : (
                <p className={s.line} data-testid='deriv-asked'>
                    {`${taipeiClock(askedAt)} 查詢，${pace}。每一列寫的是最後一筆成交的時間。`}
                </p>
            )}
        </>
    );
}

/** 開那一檔的交易頁（不開下單面板），把畫面上的順序交給上一檔／下一檔。from＝標的股票：返回時仍照原本的清單 */
export function openDeriv(title: string, entries: readonly SymbolEntry[], code: string, from: string): void {
    rememberSymbolList(title, entries, code, from);
    closeDerivSheet();
    navigate({ name: 'trade', code });
}

export const stockName = (c: ContractInfo): string => c.name || getCachedContract(c.code)?.name || c.code;
