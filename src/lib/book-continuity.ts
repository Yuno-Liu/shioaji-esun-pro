// src/lib/book-continuity.ts — fork：手上這份五檔、這筆成交是不是「從收到到現在一直訂閱著」
//
// 行情 store 不清掉舊資料：退訂或斷線後，最後一份五檔與最後一筆成交還留著。之後再打開同一檔，在新的到達前那些是舊的，
// 不能當成現在的價。成交時間看不出來（冷門股可能很久沒成交），所以記訂閱有沒有中斷：
// - quote-ownership 開始訂閱、退訂成交（Tick）或五檔（BidAsk）時呼叫 setQuoteFeed；stream 連線狀態改變、伺服器維護時自己標記。
// - 中斷當下 store 裡的那一份標成舊的；之後收到的是新物件，自然就不是舊的。
//   這個頁面沒有在訂閱時收到的（退訂後才晚到、別的裝置或上一次載入留下的訂閱）也算舊的：之後不保證會更新。
// - tradeFeedEpoch：成交訂閱每中斷一次就換一個值。沒有新成交時，只有同一個值之內讀的快照才算現在的（use-live-snapshot）。
// 只有標記，不改 store 內容；手機的 use-paced-quote 讀它，桌面不受影響。

import type { ContractBase } from './types/contract';
import type { SseBidAsk, SseTick } from './types/market';

type FeedState = 'opening' | 'open' | 'closed';
type FeedType = 'Tick' | 'BidAsk';
type FeedContract = Pick<ContractBase, 'code' | 'target_code'>;
type Frame = SseBidAsk | SseTick;

const old = new WeakSet<Frame>();
/** 沒有紀錄＝這個頁面還沒訂過。breaks：中斷過幾次 */
const feeds = new Map<string, { state: FeedState; breaks: number }>();
/** 全部一起中斷（斷線、維護）的次數 */
let allBreaks = 0;
const listeners = new Set<() => void>();
let breakFrames: ((codes: readonly string[], type: FeedType, oddLot: boolean) => void) | null = null;

const feedKey = (code: string, type: FeedType, oddLot: boolean) => `${code}:${type}${oddLot ? ':odd' : ''}`;
const emit = () => listeners.forEach(l => l());

export function markOldFrame(frame: Frame): void { old.add(frame); }
export function isOldFrame(frame: Frame | undefined): boolean { return !!frame && old.has(frame); }

/** stream 登記：把 store 裡這些代碼的五檔或成交標成舊的並通知畫面 */
export function onFeedBreak(handler: typeof breakFrames): void { breakFrames = handler; }

/** opening：正要送出訂閱；open：訂閱有結果了；closed：正要退訂。前後兩者手上的都不再連續 */
export function setQuoteFeed(contract: FeedContract, type: FeedType, oddLot: boolean, state: FeedState): void {
    const code = contract.target_code || contract.code;
    const key = feedKey(code, type, oddLot);
    const breaks = feeds.get(key)?.breaks ?? 0;
    feeds.set(key, { state, breaks: state === 'open' ? breaks : breaks + 1 });
    if (state !== 'open') breakFrames?.([code, contract.code], type, oddLot);
    emit();
}

/** 重新連線後這個商品重新訂閱成功：這之前讀的快照可能漏掉成交，換一個 epoch。手上的成交不標（連上後才收到的是新的） */
export function noteFeedReplayed(body: Record<string, unknown>): void {
    const feed = feeds.get(feedKey(String(body.target_code || body.code), body.quote_type as FeedType, body.intraday_odd === true));
    if (!feed) return;
    feed.breaks++;
    emit();
}

/** 全部的訂閱都算中斷過：斷線、維護（stream 另外標記手上的資料） */
export function noteAllFeedsBroken(): void {
    allBreaks++;
    emit();
}

/** code：實際商品代碼（連續月份用 target_code） */
export const isFeedOpen = (code: string, type: FeedType, oddLot: boolean) => feeds.get(feedKey(code, type, oddLot))?.state === 'open';
/** 這個頁面正在訂閱（含訂閱請求送出中）；沒有紀錄的不算 */
export const isFeedHeld = (code: string, type: FeedType, oddLot: boolean) => (feeds.get(feedKey(code, type, oddLot))?.state ?? 'closed') !== 'closed';
/** 整股成交目前這一段訂閱；還沒訂閱好是 null */
export const tradeFeedEpoch = (code: string) => (isFeedOpen(code, 'Tick', false) ? `${allBreaks}.${feeds.get(feedKey(code, 'Tick', false))!.breaks}` : null);

export function subscribeFeeds(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
