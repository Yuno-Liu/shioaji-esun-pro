// src/mobile/hooks/use-paced-quote.ts — 手機畫面用的行情 hook：每秒最多重繪約 10 次、只在用得到的欄位改變時重繪
//
// 上游 useQuote 每次行情通知（最多每 50 ms）都重繪，而且一律訂閱成交與五檔。桌面照舊用它；手機的大元件改用這裡的：
// - usePacedQuote：訂閱同 useQuote；閒置時第一筆立即顯示，之後每 QUOTE_REPAINT_MS 顯示最新的一筆。
//   same 決定哪些改變不必重繪（交易頁標頭只看成交、下單面板只看成交價與買賣一）。
//   tickOnly 只訂成交（委託列）；every 改變重繪的間隔。
// - useTickQuote：自選列用，只訂成交（指數訂 Quote；美股照原本兩種都訂）。列自己節流重繪。
// 成交也一樣：訂閱中斷過的最後一筆成交照樣放在 tick（圖表、清單可以繼續顯示），但帶 tradeOld，下單面板與條件單不當它是現在的價。
// store 裡的五檔可能是上次看這檔時留下的（自選列只訂成交後，五檔離開交易頁就停了），或斷線前的：訂閱中斷過
// （lib/book-continuity）就不放在 bidask，改放 oldBook，直到新的五檔到達。讀 bidask 的地方因此不會拿它當現在的買賣價；
// 五檔畫面等 BOOK_WAIT_MS 還沒有新的，才以 oldBook 顯示並標示時間，不能點價。

import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react';
import type { PriceQuoteState } from '../../hooks/use-stream';
import { isFeedOpen, isOldFrame, subscribeFeeds } from '../../lib/book-continuity';
import { ensureContract } from '../../lib/contracts-cache';
import { marketTime } from '../../lib/display-book';
import { retainContractQuotes, retainQuote } from '../../lib/quote-ownership';
import { ensureStream, getQuote, subscribeQuoteStore, type QuoteState } from '../../lib/stream';
import type { SseBidAsk } from '../../lib/types/market';
import { BOOK_QUIET_MS, watchQuietBook } from '../lib/quiet-book';

export const QUOTE_REPAINT_MS = 100;
/** 訂閱五檔後等多久；之後才算「沒有五檔」 */
export const BOOK_WAIT_MS = 3_000;
/** 訂閱一直沒有結果（商品資料讀不到、網路很慢）時，最多等多久 */
export const BOOK_WAIT_MAX_MS = 15_000;

/**
 * oldBook：訂閱中斷過的五檔，只供標示時間後顯示；有它時 bidask 一定是 undefined。
 * tradeOld：最後一筆成交之後訂閱中斷過，可能漏掉更新的成交
 */
export type PacedQuote = QuoteState & { oldBook?: SseBidAsk; tradeOld?: true };
type Quote = PacedQuote | undefined;
export type SameQuote = (a: Quote, b: Quote) => boolean;

const sameFrames: SameQuote = (a, b) => a?.tick === b?.tick && a?.index === b?.index && a?.bidask === b?.bidask && a?.oldBook === b?.oldBook && a?.tradeOld === b?.tradeOld;
/** 只看成交與指數：五檔改變不重繪 */
export const sameTrade: SameQuote = (a, b) => a?.tick === b?.tick && a?.index === b?.index;

// 「這個時段開盤了沒」要看行情的時間（lib/session-price），所以換分鐘也算改變
const frameKey = (f: { date?: string; time?: string; simtrade?: boolean } | undefined) => (f ? `${f.date} ${f.time?.slice(0, 5)} ${!!f.simtrade}` : '');
const bestOf = (prices: readonly string[] | undefined) => `${prices?.[0]} ${prices?.find(p => Number(p) > 0)}`;
/** 只看成交價與買賣一（下單面板） */
export const sameBest: SameQuote = (a, b) => sameFrames(a, b) || (
    a?.tradeOld === b?.tradeOld && a?.tick?.close === b?.tick?.close && frameKey(a?.tick) === frameKey(b?.tick)
    && bestOf(a?.bidask?.bid_price) === bestOf(b?.bidask?.bid_price) && bestOf(a?.bidask?.ask_price) === bestOf(b?.bidask?.ask_price)
    && frameKey(a?.bidask) === frameKey(b?.bidask));

/** 一個元件看的一檔行情：get 回傳目前顯示的那一份 */
export function pacedFeed(code: string | null, oddLot = false, same: SameQuote = sameFrames, every = QUOTE_REPAINT_MS) {
    const read = (): Quote => {
        const q = code ? getQuote(code, oddLot) : undefined;
        const oldBook = isOldFrame(q?.bidask);
        const tradeOld = isOldFrame(q?.lastTrade ?? q?.tick);
        if (!q || (!oldBook && !tradeOld)) return q;
        return { ...q, ...(oldBook ? { bidask: undefined, oldBook: q.bidask } : {}), ...(tradeOld ? { tradeOld } : {}) };
    };
    let shown = read();
    let seen = shown;
    let shownAt = 0;
    return {
        get: () => shown,
        subscribe(notify: () => void): () => void {
            if (!code) return () => undefined;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const show = (next: Quote) => {
                if (same(shown, next)) return;
                shown = next;
                shownAt = Date.now();
                notify();
            };
            const onQuote = () => {
                const next = read();
                // 剛進入試撮：還沒顯示的最後一筆真實成交先顯示，畫面要沿用它
                if (next?.tick?.simtrade && seen?.tick && !seen.tick.simtrade) show(seen);
                seen = next;
                if (timer !== undefined) return;
                const wait = shownAt + every - Date.now();
                if (wait <= 0) { show(next); return; }
                timer = setTimeout(() => { timer = undefined; show(seen); }, wait);
            };
            const off = subscribeQuoteStore(code, onQuote, oddLot);
            onQuote(); // 建立到訂閱之間可能有新的
            return () => {
                off();
                clearTimeout(timer);
            };
        },
    };
}

function useRetained(code: string | null, oddLot: boolean, tickOnly: boolean) {
    useEffect(() => {
        ensureStream();
        let active = true;
        let release: (() => void) | undefined;
        if (code) {
            void ensureContract(code).then(c => {
                if (!active) return;
                if (tickOnly && c.security_type !== 'IND' && c.region !== 'US') {
                    // 零股行情只有股票有（同 retainContractQuotes）
                    if (!oddLot || c.security_type === 'STK') release = retainQuote(c, 'Tick', oddLot ? { oddLot } : undefined);
                    return;
                }
                const drop = retainContractQuotes(c, oddLot ? { oddLot } : undefined);
                const unwatch = tickOnly ? undefined : watchQuietBook(c, oddLot);
                release = () => { unwatch?.(); drop(); };
            }).catch(() => undefined);
        }
        return () => { active = false; release?.(); };
    }, [code, oddLot, tickOnly]);
}

export interface PacedQuoteOptions {
    oddLot?: boolean;
    same?: SameQuote;
    /** 只訂成交，不下載用不到的五檔 */
    tickOnly?: boolean;
    /** 最快多久重繪一次（毫秒） */
    every?: number;
}

export function usePacedQuote(code: string | null, { oddLot = false, same = sameFrames, tickOnly = false, every = QUOTE_REPAINT_MS }: PacedQuoteOptions = {}): Quote {
    useRetained(code, oddLot, tickOnly);
    const feed = useMemo(() => pacedFeed(code, oddLot, same, every), [code, oddLot, same, every]);
    return useSyncExternalStore(feed.subscribe, feed.get);
}

/** 可見的自選列：只訂成交，不下載用不到的五檔 */
export function useTickQuote(code: string): PriceQuoteState | undefined {
    useRetained(code, false, true);
    const tick = useSyncExternalStore(l => subscribeQuoteStore(code, l), () => getQuote(code)?.tick);
    const index = useSyncExternalStore(l => subscribeQuoteStore(code, l), () => getQuote(code)?.index);
    return useMemo(() => (tick || index ? { tick, index } : undefined), [tick, index]);
}

/** 剛換到這檔、還在等第一份五檔。code：實際商品代碼（連續月份用 target_code） */
export function useBookWait(code: string, oddLot: boolean): boolean {
    const key = `${code}:${oddLot}`;
    const subscribed = useSyncExternalStore(subscribeFeeds, () => isFeedOpen(code, 'BidAsk', oddLot));
    const [waited, setWaited] = useState<string | null>(null);
    useEffect(() => {
        const timer = setTimeout(() => setWaited(key), subscribed ? BOOK_WAIT_MS : BOOK_WAIT_MAX_MS);
        return () => clearTimeout(timer);
    }, [key, subscribed]);
    return waited !== key;
}

/** 這份五檔的時間超過 BOOK_QUIET_MS 了（可能只是沒有變動，也可能收不到新的）；時間到自己重繪 */
export function useQuietBook(book: SseBidAsk | undefined): boolean {
    const [, rerender] = useReducer((n: number) => n + 1, 0);
    const due = marketTime(book?.date, book?.time) + BOOK_QUIET_MS;
    useEffect(() => {
        const wait = due - Date.now();
        if (!(wait > 0)) return;
        const timer = setTimeout(rerender, wait);
        return () => clearTimeout(timer);
    }, [due]);
    return Date.now() >= due;
}
