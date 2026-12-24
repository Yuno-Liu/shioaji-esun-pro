// src/mobile/hooks/use-paced-quote.ts — 手機畫面用的行情 hook：每秒最多重繪約 10 次、只在用得到的欄位改變時重繪
//
// 上游 useQuote 每次行情通知（最多每 50 ms）都重繪，而且一律訂閱成交與五檔。桌面照舊用它；手機的大元件改用這裡的：
// - usePacedQuote：訂閱同 useQuote；閒置時第一筆立即顯示，之後每 QUOTE_REPAINT_MS 顯示最新的一筆。
//   same 決定哪些改變不必重繪（交易頁標頭只看成交、下單面板只看成交價與買賣一）。
// - useTickQuote：自選列用，只訂成交（指數訂 Quote；美股照原本兩種都訂）。列自己節流重繪。
// 進頁當下 store 裡的五檔可能是上次看這檔時留下的（自選列只訂成交後，五檔離開交易頁就停了）：成交比它新很多時
// 先不給，等新的五檔；BOOK_WAIT_MS 內都沒有新的（收盤後不會再送），就照舊給手上這份。

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { PriceQuoteState } from '../../hooks/use-stream';
import { ensureContract } from '../../lib/contracts-cache';
import { marketTime } from '../../lib/display-book';
import { retainContractQuotes, retainQuote } from '../../lib/quote-ownership';
import { ensureStream, getQuote, subscribeQuoteStore, type QuoteState } from '../../lib/stream';

export const QUOTE_REPAINT_MS = 100;
/** 進頁後等五檔多久；之後才算「沒有五檔」 */
export const BOOK_WAIT_MS = 3_000;
/** 成交比五檔晚這麼久以上：這份五檔是以前留下的 */
const OLD_BOOK_MS = 5_000;

type Quote = QuoteState | undefined;
export type SameQuote = (a: Quote, b: Quote) => boolean;

const sameFrames: SameQuote = (a, b) => a?.tick === b?.tick && a?.index === b?.index && a?.bidask === b?.bidask;
/** 只看成交與指數：五檔改變不重繪 */
export const sameTrade: SameQuote = (a, b) => a?.tick === b?.tick && a?.index === b?.index;

// 「這個時段開盤了沒」要看行情的時間（lib/session-price），所以換分鐘也算改變
const frameKey = (f: { date?: string; time?: string; simtrade?: boolean } | undefined) => (f ? `${f.date} ${f.time?.slice(0, 5)} ${!!f.simtrade}` : '');
const bestOf = (prices: readonly string[] | undefined) => `${prices?.[0]} ${prices?.find(p => Number(p) > 0)}`;
/** 只看成交價與買賣一（下單面板） */
export const sameBest: SameQuote = (a, b) => sameFrames(a, b) || (
    a?.tick?.close === b?.tick?.close && frameKey(a?.tick) === frameKey(b?.tick)
    && bestOf(a?.bidask?.bid_price) === bestOf(b?.bidask?.bid_price) && bestOf(a?.bidask?.ask_price) === bestOf(b?.bidask?.ask_price)
    && frameKey(a?.bidask) === frameKey(b?.bidask));

const isOldBook = (q: Quote) => !!q?.bidask && !!q.tick
    && marketTime(q.tick.date, q.tick.time) - marketTime(q.bidask.date, q.bidask.time) > OLD_BOOK_MS;

/** 一個元件看的一檔行情：get 回傳目前顯示的那一份 */
export function pacedFeed(code: string | null, oddLot = false, same: SameQuote = sameFrames) {
    const first = code ? getQuote(code, oddLot) : undefined;
    let oldBook = isOldBook(first) ? first?.bidask : undefined;
    const read = (): Quote => {
        const q = code ? getQuote(code, oddLot) : undefined;
        return q?.bidask && q.bidask === oldBook ? { ...q, bidask: undefined } : q;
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
                const wait = shownAt + QUOTE_REPAINT_MS - Date.now();
                if (wait <= 0) { show(next); return; }
                timer = setTimeout(() => { timer = undefined; show(seen); }, wait);
            };
            const off = subscribeQuoteStore(code, onQuote, oddLot);
            const giveUp = oldBook && setTimeout(() => { oldBook = undefined; onQuote(); }, BOOK_WAIT_MS);
            onQuote(); // 建立到訂閱之間可能有新的
            return () => {
                off();
                clearTimeout(timer);
                if (giveUp) clearTimeout(giveUp);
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
                release = tickOnly && c.security_type !== 'IND' && c.region !== 'US' ? retainQuote(c, 'Tick') : retainContractQuotes(c, oddLot ? { oddLot } : undefined);
            }).catch(() => undefined);
        }
        return () => { active = false; release?.(); };
    }, [code, oddLot, tickOnly]);
}

export function usePacedQuote(code: string | null, { oddLot = false, same = sameFrames }: { oddLot?: boolean; same?: SameQuote } = {}): Quote {
    useRetained(code, oddLot, false);
    const feed = useMemo(() => pacedFeed(code, oddLot, same), [code, oddLot, same]);
    return useSyncExternalStore(feed.subscribe, feed.get);
}

/** 可見的自選列：只訂成交，不下載用不到的五檔 */
export function useTickQuote(code: string): PriceQuoteState | undefined {
    useRetained(code, false, true);
    const tick = useSyncExternalStore(l => subscribeQuoteStore(code, l), () => getQuote(code)?.tick);
    const index = useSyncExternalStore(l => subscribeQuoteStore(code, l), () => getQuote(code)?.index);
    return useMemo(() => (tick || index ? { tick, index } : undefined), [tick, index]);
}

/** 剛換到這檔、還在等第一份五檔 */
export function useBookWait(key: string): boolean {
    const [waited, setWaited] = useState<string | null>(null);
    useEffect(() => {
        const timer = setTimeout(() => setWaited(key), BOOK_WAIT_MS);
        return () => clearTimeout(timer);
    }, [key]);
    return waited !== key;
}
