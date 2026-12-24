// src/mobile/lib/quiet-book.ts — 五檔太久沒動靜時，再送一次訂閱
//
// 伺服器的訂閱是所有裝置共用的：另一台裝置離開同一檔時會退訂，這個頁面的連線還在，但從此收不到行情，也沒有任何通知。
// 所以看著五檔的時候（交易頁、下單面板）：頁面在前景、串流 LIVE、在這個商品的交易時段內，BOOK_QUIET_MS 沒有收到五檔
// 就再送一次訂閱（成交與五檔），之後最多每 BOOK_QUIET_MS 一次。冷門股本來就可能沒動靜，所以不把手上的五檔當成舊的。
// 同一檔不論幾個元件在看都只算一份；請求排在 quote-ownership 的佇列裡，前一次還沒結束就不再送。國定假日不另外判斷。

import { inSession } from '../../lib/conditional/session';
import { resendContractQuotes } from '../../lib/quote-ownership';
import { getQuote, getStreamStatus, subscribeQuoteStore } from '../../lib/stream';
import type { ContractBase } from '../../lib/types/contract';

export const BOOK_QUIET_MS = 30_000;
/** 條件不符（在背景、斷線、收盤）時多久再看一次 */
const RECHECK_MS = 5_000;

const watches = new Map<string, { refs: number; stop: () => void }>();

function start(contract: ContractBase, oddLot: boolean): () => void {
    const { code } = contract;
    const market = contract.security_type === 'FUT' || contract.security_type === 'OPT' ? 'futures' : 'stock';
    let book = getQuote(code, oddLot)?.bidask;
    let since = Date.now();
    let sending = false;
    let timer: ReturnType<typeof setTimeout>;
    const allowed = () => !sending && getStreamStatus() === 'live' && inSession(Date.now(), market)
        && (typeof document === 'undefined' || document.visibilityState !== 'hidden');
    const check = () => {
        let wait = since + BOOK_QUIET_MS - Date.now();
        if (wait <= 0 && allowed()) {
            since = Date.now();
            wait = BOOK_QUIET_MS;
            sending = true;
            void resendContractQuotes(contract, { oddLot }).finally(() => { sending = false; });
        }
        timer = setTimeout(check, wait > 0 ? wait : RECHECK_MS);
    };
    const off = subscribeQuoteStore(code, () => {
        const next = getQuote(code, oddLot)?.bidask;
        if (next === book) return;
        book = next;
        since = Date.now();
    }, oddLot);
    check();
    return () => { off(); clearTimeout(timer); };
}

/** 開始看一檔的五檔；回傳結束。指數沒有五檔、美股另有自己的訂閱方式，都不處理 */
export function watchQuietBook(contract: ContractBase, oddLot: boolean): () => void {
    if (contract.security_type === 'IND' || contract.region === 'US') return () => undefined;
    const key = `${contract.code}${oddLot ? ':odd' : ''}`;
    const watch = watches.get(key) ?? { refs: 0, stop: start(contract, oddLot) };
    watch.refs++;
    watches.set(key, watch);
    return () => {
        if (--watch.refs > 0) return;
        watch.stop();
        watches.delete(key);
    };
}
