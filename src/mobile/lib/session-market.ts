// src/mobile/lib/session-market.ts — 下單面板用哪些行情當「現在的價」（上游 #674，規則同 lib/session-price）
//
// lib/session-price 的 sessionPrices 直接給出一個價；手機面板另外要標示來源（成交／快照）、試撮時沿用上一筆真實成交，
// 所以這裡只決定「成交與快照哪些還算這個時段的」，價格與來源仍由 marketPrice／headerQuote 決定：
// - 有這個時段（opened 之後，或沒有日期）的成交或快照：只留這個時段的。
// - 都沒有、而且這個時段真的開盤了（sessionOpened）：waiting＝還沒有成交，一律不給上一個時段的價。
// - 沒有開盤的證據（國定假日、沒有夜盤的商品，或行情還沒到）：照舊給最近一個時段的，並標 unproven。
import { marketTime } from '../../lib/display-book';
import { sessionOpened } from '../../lib/session-price';
import type { Snapshot } from '../../lib/types/market';

interface Timed { date?: string; time?: string; simtrade?: boolean }

export interface SessionMarket<T> {
    trade: T | undefined;
    snapshot: Snapshot | undefined;
    /** 這個時段已開盤，還沒有成交 */
    waiting: boolean;
    /** 給的是最近一次「應該開盤」之前的價，而且還不知道這個時段有沒有開 */
    unproven: boolean;
}

/** 開盤後這麼久以上的試撮，是在等下一次開盤（例如假日隔天早上），不能證明上一次有開 */
const TRIAL_BELONGS_MS = 12 * 3600_000;

/** trade：最近一筆真實成交（呼叫端已排除試撮）。opened：useLastOpen() */
export function sessionMarket<T extends Timed>(
    /** oldBook：訂閱中斷過的五檔（use-paced-quote），不能點價，但仍能證明開過盤 */
    quote: { tick?: Timed; bidask?: Timed; oldBook?: Timed } | null | undefined,
    trade: T | undefined,
    snapshot: Snapshot | null | undefined,
    opened: number,
): SessionMarket<T> {
    const snap = snapshot ?? undefined;
    const oldTrade = !!trade && marketTime(trade.date, trade.time) < opened;
    const oldSnapshot = !!snap && marketTime(snap.datetime) < opened;
    if ((trade && !oldTrade) || (snap && !oldSnapshot && snap.close > 0)) {
        return { trade: oldTrade ? undefined : trade, snapshot: oldSnapshot ? undefined : snap, waiting: false, unproven: false };
    }
    const proof = (f: Timed | undefined) => (f?.simtrade && marketTime(f.date, f.time) - opened > TRIAL_BELONGS_MS ? undefined : f);
    const frames = { tick: proof(quote?.tick), bidask: proof(quote?.bidask ?? quote?.oldBook) } as Parameters<typeof sessionOpened>[0];
    if (sessionOpened(frames, snap, opened)) return { trade: undefined, snapshot: undefined, waiting: true, unproven: false };
    return { trade, snapshot: snap, waiting: false, unproven: oldTrade || (oldSnapshot && snap.close > 0) };
}
