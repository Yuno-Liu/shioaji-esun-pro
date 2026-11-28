// src/mobile/components/us/us-best-quote.tsx — 美股最佳一檔（唯讀；延遲載入，美股交易頁 chunk）
//
// 美股行情只有最佳一檔（bidask_stk_us）：一列「買量｜買價｜賣價｜賣量」加價差。
// 資料與上游 useDisplayBook 相同：useSnapshotBaseline（美股快照轉台股形狀墊底）＋行情 store 的 bidask，交給 displayBook
// 決定用哪一個（即時一檔較新就換掉快照）；book.source === 'snapshot' 時標「快照一檔」。
// 與 useDisplayBook 的差別：不呼叫 useQuote（它會再 retain 一次 Tick／BidAsk），只讀 store；訂閱由頁首 useQuote 持有。
// 手機規格 S1：格子是不可點的 div（沒有點價下單、沒有 openTicket）。

import { useMemo, useSyncExternalStore } from 'react';
import { useSnapshotBaseline } from '../../../hooks/use-display-book';
import { displayBook } from '../../../lib/display-book';
import { getQuote, subscribeQuoteStore } from '../../../lib/stream';
import type { ContractInfo } from '../../../lib/types/contract';
import { fmtUsChange, fmtUsPrice, usPriceDecimals } from '../../../lib/us/decimal';
import { fmtInt } from '../../lib/num-format';
import * as styles from './us-panel.css';

export const US_BOOK_LABEL = { stream: '最佳一檔', snapshot: '快照一檔' } as const;

export interface UsBestQuoteProps {
    /** 美股商品鍵（US:AAPL） */
    quoteKey: string;
    contract: ContractInfo;
}

/** 價差（賣價 − 買價，依價格的小數位四捨五入）；任一邊沒有或交叉時 null */
export function usSpread(bid: number | undefined, ask: number | undefined): number | null {
    if (bid === undefined || ask === undefined || !(ask > bid)) return null;
    return Number((ask - bid).toFixed(Math.max(usPriceDecimals(bid), usPriceDecimals(ask))));
}

export function UsBestQuote({ quoteKey, contract }: UsBestQuoteProps) {
    const { snapshot } = useSnapshotBaseline(quoteKey, undefined, contract);
    const bidask = useSyncExternalStore(
        l => subscribeQuoteStore(quoteKey, l),
        () => getQuote(quoteKey)?.bidask,
    );
    const book = useMemo(() => displayBook(quoteKey, snapshot, bidask), [quoteKey, snapshot, bidask]);
    const bid = book?.bids[0];
    const ask = book?.asks[0];
    const spread = usSpread(bid?.price, ask?.price);
    const dash = '—';
    return (
        <div className={styles.book} data-testid='us-best-quote'>
            <div className={styles.bookMeta}>
                <span data-testid='us-book-source' data-source={book?.source ?? 'none'}>
                    {book?.source === 'snapshot' ? US_BOOK_LABEL.snapshot : US_BOOK_LABEL.stream}
                </span>
                <span data-testid='us-book-spread'>價差 {spread !== null ? fmtUsChange(spread, bid?.price ?? ask?.price) : dash}</span>
            </div>
            <div className={styles.bookHead}>
                <span className={styles.bookLeft}>買量</span>
                <span className={styles.bookRight}>買價</span>
                <span className={styles.bookLeft}>賣價</span>
                <span className={styles.bookRight}>賣量</span>
            </div>
            {/* 唯讀：div，不可點價（手機規格 S1） */}
            <div className={styles.bookRow} data-testid='us-book-row'>
                <div className={styles.bookLeft} data-testid='us-book-bid-vol'>{bid ? fmtInt(bid.vol) : dash}</div>
                <div className={`${styles.bookRight} ${styles.bookPrice}`} data-testid='us-book-bid'>{bid ? fmtUsPrice(bid.price) : dash}</div>
                <div className={`${styles.bookLeft} ${styles.bookPrice}`} data-testid='us-book-ask'>{ask ? fmtUsPrice(ask.price) : dash}</div>
                <div className={styles.bookRight} data-testid='us-book-ask-vol'>{ask ? fmtInt(ask.vol) : dash}</div>
            </div>
        </div>
    );
}
