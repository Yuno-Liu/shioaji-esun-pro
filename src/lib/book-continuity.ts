// src/lib/book-continuity.ts — fork：手上這份五檔是不是「從收到到現在一直訂閱著」
//
// 行情 store 不清掉舊資料：退訂或斷線後，最後一份五檔還留著。之後再打開同一檔，在新的五檔到達前那份是舊的，
// 不能拿來點價。成交時間看不出來（冷門股可能很久沒成交），所以記訂閱有沒有中斷：
// - quote-ownership 開始訂閱、退訂五檔時呼叫 setBookFeed；stream 連線狀態改變、伺服器維護時自己標記。
// - 中斷當下 store 裡的五檔標成舊的；之後收到的是新物件，自然就不是舊的。退訂後才晚到的也算舊的。
// 只有標記，不改 store 內容；手機的 use-paced-quote 讀它，桌面不受影響。

import type { ContractBase } from './types/contract';
import type { SseBidAsk } from './types/market';

type FeedState = 'opening' | 'open' | 'closed';
type BookContract = Pick<ContractBase, 'code' | 'target_code'>;

const old = new WeakSet<SseBidAsk>();
/** 沒有紀錄＝這個頁面還沒訂過 */
const feeds = new Map<string, FeedState>();
const listeners = new Set<() => void>();
let breakBooks: ((codes: readonly string[], oddLot: boolean) => void) | null = null;

const feedKey = (code: string, oddLot: boolean) => `${code}${oddLot ? ':odd' : ''}`;

export function markOldBook(book: SseBidAsk): void { old.add(book); }
export function isOldBook(book: SseBidAsk | undefined): boolean { return !!book && old.has(book); }

/** stream 登記：把 store 裡這些代碼的五檔標成舊的並通知畫面 */
export function onBookBreak(handler: typeof breakBooks): void { breakBooks = handler; }

/** opening：正要送出訂閱；open：訂閱有結果了；closed：正要退訂。前後兩者手上的五檔都不再連續 */
export function setBookFeed(contract: BookContract, oddLot: boolean, state: FeedState): void {
    const code = contract.target_code || contract.code;
    feeds.set(feedKey(code, oddLot), state);
    if (state !== 'open') breakBooks?.([code, contract.code], oddLot);
    listeners.forEach(l => l());
}

/** code：實際商品代碼（連續月份用 target_code） */
export const isBookFeedOpen = (code: string, oddLot: boolean) => feeds.get(feedKey(code, oddLot)) === 'open';
export const isBookFeedClosed = (code: string, oddLot: boolean) => feeds.get(feedKey(code, oddLot)) === 'closed';

export function subscribeBookFeeds(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
