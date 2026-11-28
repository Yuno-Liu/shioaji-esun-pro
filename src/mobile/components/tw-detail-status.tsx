// src/mobile/components/tw-detail-status.tsx — 永豐台股（證券 S／期貨 F）庫存明細與沖銷明細的共用查詢狀態
//
// 只被延遲載入的明細元件（tw-position-detail、account/tw-pnl-detail）引用，不進首屏。
// 行為比照桌面 components/tw-account-detail（useDetailError、useEmptyText）：
// - 掛載時查一次（使用者展開才掛載）；之後只在使用者按「重試」時再查，不自動重查、不輪詢。
// - 空資料：模擬環境 SDK 對台股明細回空陣列 →「模擬環境不提供台股庫存明細（正式環境由券商帳務提供）」；正式環境「沒有…」。
// - 錯誤：TW_POSITION_DETAIL_MISMATCH／TW_PNL_DETAIL_MISMATCH（快取已變）是一般提示＋重試；其餘以 classifyAccountQueryError
//   分類：暫時性／未開放（503、6044、AS400）中性樣式＋重試，其他為錯誤樣式＋重試；模擬環境不分類。原始錯誤訊息一律顯示。
// 只讀：沒有任何下單、改單、刪單或平倉入口（規格 S1）。

import { useEffect, useRef, useState } from 'react';
import { useServerInfo } from '../../lib/server-info-store';
import { classifyAccountQueryError, type AccountQueryErrorKind } from '../../lib/trading-limits-error';
import { TW_PNL_DETAIL_MISMATCH, TW_POSITION_DETAIL_MISMATCH, type TwMarket } from '../../lib/tw-account-detail';
import { InlineNote } from '../ui/inline-note';
import { Skeleton } from '../ui/skeleton';

/** 明細所屬市場的名稱：證券帳戶「台股」、期貨帳戶「期貨／選擇權」（同桌面 twMarketLabel） */
export const twMarketLabel = (market: TwMarket) => (market === 'F' ? '期貨／選擇權' : '台股');

export const TW_DETAIL_TEXT = {
    empty: (what: string, market: TwMarket, sim: boolean) =>
        (sim ? `模擬環境不提供${twMarketLabel(market)}${what}（正式環境由券商帳務提供）` : `沒有${what}`),
    unavailable: (what: string) => `券商${what}服務目前未開放`,
    temporary: '券商暫時查不到資料，稍後再試',
    failed: (what: string) => `${what}查詢失敗`,
    rawPrefix: '原始訊息：',
    retry: '重試',
} as const;

export type TwDetailErrorKind = 'mismatch' | 'temporary' | 'error';

/** 錯誤分類：不符（快取已變）／暫時性或未開放／其他；模擬環境不分類（一律 error） */
export function twDetailErrorKind(error: string, simulation: boolean): { kind: TwDetailErrorKind; broker: AccountQueryErrorKind } {
    if (error === TW_POSITION_DETAIL_MISMATCH || error === TW_PNL_DETAIL_MISMATCH) return { kind: 'mismatch', broker: null };
    const broker = simulation ? null : classifyAccountQueryError(error);
    return { kind: broker ? 'temporary' : 'error', broker };
}

const errorText = (e: unknown): string => (e instanceof Error && e.message ? e.message : String(e || '查詢失敗'));

export interface TwDetailQuery<T> {
    data: T[] | null;
    error: string | null;
    loading: boolean;
    retry: () => void;
}

/**
 * 掛載時查一次；retry() 由使用者觸發才再查。卸載後的回應丟棄。
 * 同一次嘗試的請求記在 ref：StrictMode（開發模式）重跑 effect 時沿用同一個 promise，不重複送出查詢。
 */
export function useTwDetailQuery<T>(load: () => Promise<T[]>): TwDetailQuery<T> {
    const [attempt, setAttempt] = useState(0);
    const [state, setState] = useState<{ data: T[] | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
    const inflight = useRef<{ attempt: number; promise: Promise<T[]> } | null>(null);
    useEffect(() => {
        let alive = true;
        setState(s => ({ ...s, error: null, loading: true }));
        if (inflight.current?.attempt !== attempt) inflight.current = { attempt, promise: load() };
        inflight.current.promise.then(
            data => { if (alive) setState({ data: Array.isArray(data) ? data : [], error: null, loading: false }); },
            (e: unknown) => { if (alive) setState({ data: null, error: errorText(e), loading: false }); },
        );
        return () => { alive = false; };
        // 只在掛載與使用者按「重試」時查詢（load 每次渲染都是新函式，不列入相依）
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [attempt]);
    return { ...state, retry: () => setAttempt(n => n + 1) };
}

/** 載入中／錯誤／空資料；有資料時回傳 null（呼叫端顯示明細） */
export function TwDetailStatus<T>({ query, what, market }: { query: TwDetailQuery<T>; what: string; market: TwMarket }) {
    const sim = useServerInfo()?.simulation === true;
    const { data, error, loading, retry } = query;
    if (loading) return <Skeleton label={`${what}查詢中…`} rows={2} testId='tw-detail-loading' />;
    if (error !== null) {
        const { kind, broker } = twDetailErrorKind(error, sim);
        const action = { label: TW_DETAIL_TEXT.retry, onClick: retry, testId: 'tw-detail-retry' };
        if (kind === 'mismatch') {
            return (
                <div data-testid='tw-detail-error' data-kind={kind}>
                    <InlineNote tone='info' role='status' action={action}>{error}</InlineNote>
                </div>
            );
        }
        const head = kind === 'temporary'
            ? (broker === 'unavailable' ? TW_DETAIL_TEXT.unavailable(what) : TW_DETAIL_TEXT.temporary)
            : TW_DETAIL_TEXT.failed(what);
        return (
            <div data-testid='tw-detail-error' data-kind={kind}>
                <InlineNote tone={kind === 'temporary' ? 'info' : 'danger'} role={kind === 'temporary' ? 'status' : 'alert'} action={action}>
                    {head}
                    <br />
                    <span data-testid='tw-detail-raw-error'>{TW_DETAIL_TEXT.rawPrefix}{error}</span>
                </InlineNote>
            </div>
        );
    }
    if (!data || data.length === 0) {
        return (
            <div data-testid='tw-detail-empty'>
                <InlineNote tone='info' role='status'>{TW_DETAIL_TEXT.empty(what, market, sim)}</InlineNote>
            </div>
        );
    }
    return null;
}
