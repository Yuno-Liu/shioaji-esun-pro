// src/mobile/components/derivs/futures-part.tsx — 「股期・權證」面板的股期：一般、小型、ETF 期貨的實際月份
//
// 價差＝期貨成交價 − 現貨成交價，兩邊要是同一個交易日才算。現貨和期貨在同一個快照請求裡查。

import { memo, useEffect, useMemo } from 'react';
import type { ContractInfo } from '../../../lib/types/contract';
import { newestTradeDay, priceView, type Answer, type Trade } from '../../lib/deriv-prices';
import { taipeiDate } from '../../lib/futures-lists';
import { fmtInt } from '../../lib/num-format';
import { groupStockFutures, loadStockFutures, peekStockFutures } from '../../lib/stock-derivs';
import * as s from '../../styles/derivs.css';
import * as ms from '../../styles/market-signals.css';
import { EmptyState } from '../../ui/empty-state';
import { Skeleton } from '../../ui/skeleton';
import { ChangeText, FeedStatus, LoadFailed, openDeriv, PriceText, signed, stockName, useFeed, useLoaded, type PartProps } from './deriv-parts';

export const FUTURES_REFRESH_MS = 10_000;

interface RowProps { contract: ContractInfo; answer: Answer | undefined; stock: Trade | null; day: string | null; today: string; failed: boolean; onOpen: (code: string) => void }

const FutureRow = memo(function FutureRow({ contract, answer, stock, day, today, failed, onOpen }: RowProps) {
    const view = priceView(contract, answer, day);
    const trade = view.kind === 'trade' ? view.trade : null;
    const basis = trade && stock ? trade.price - stock.price : null;
    const month = contract.delivery_month!;
    return (
        <li>
            <button type='button' className={ms.row} onClick={() => onOpen(contract.code)} data-testid='deriv-future' data-code={contract.code}>
                <span className={ms.rowTop}>
                    <span className={ms.rowTitle}>
                        <span className={ms.rowName}>{`${month.slice(0, 4)}/${month.slice(4)}`}</span>
                        <span className={ms.rowCode}>{contract.code}</span>
                        {contract.last_trading_date === today && <span className={ms.simBadge}>今天結算</span>}
                    </span>
                    <PriceText contract={contract} view={view} day={day} today={today} failed={failed} />
                </span>
                {trade && (
                    <span className={ms.rowMeta}>
                        <span className={ms.metaLeft}>
                            <span className={s.item} data-testid='deriv-basis'>價差 {basis === null ? '—' : `${signed(basis, 2)} (${signed((basis / stock!.price) * 100, 2)}%)`}</span>
                            <span className={s.item}>量 {fmtInt(trade.volume)} 口</span>
                            {trade.time && <span className={s.item}>{trade.time}</span>}
                        </span>
                        <ChangeText contract={contract} trade={trade} />
                    </span>
                )}
            </button>
        </li>
    );
});

export function FuturesPart({ contract, feed }: PartProps) {
    const { code } = contract;
    const { data, error, retry } = useLoaded(() => peekStockFutures(code), () => loadStockFutures(code));
    const { groups, adjusted } = useMemo(() => groupStockFutures(data ?? []), [data]);
    const rows = useMemo(() => groups.flatMap(g => g.contracts), [groups]);
    const state = useFeed(feed);
    useEffect(() => {
        if (rows.length > 0) feed.want([contract, ...rows], FUTURES_REFRESH_MS);
        return () => feed.want([], FUTURES_REFRESH_MS);
    }, [feed, contract, rows]);

    const title = `${stockName(contract)} 股期`;
    const open = useMemo(() => (target: string) => openDeriv(title, rows.map(c => ({ key: c.code, name: c.name })), target), [title, rows]);

    if (error) return <LoadFailed error={error} retry={retry} testId='deriv-futures-error' />;
    if (!data) return <Skeleton label='股票期貨讀取中…' rows={5} testId='deriv-futures-loading' />;
    const adjustedText = adjusted > 0 ? `另有 ${adjusted} 個調整型契約沒有列出：除權息或減資後，每口內容和一般契約不同，不能直接和股價比。` : '';
    if (rows.length === 0) return <EmptyState title='這檔沒有股票期貨' description={adjustedText || undefined} testId='deriv-futures-empty' />;

    const today = taipeiDate();
    const day = newestTradeDay([contract, ...rows].map(c => ({ contract: c, answer: state.answers.get(c.code) })));
    const stockView = priceView(contract, state.answers.get(code), day);
    const stock = stockView.kind === 'trade' ? stockView.trade : null;
    const failed = state.error !== null;
    return (
        <div className={s.stack} data-testid='deriv-futures'>
            <FeedStatus feed={feed} state={state} contract={rows[0]!} seconds={FUTURES_REFRESH_MS / 1000} day={day} today={today} />
            <p className={s.spot} data-testid='deriv-spot'>
                <span>現貨</span>
                <PriceText contract={contract} view={stockView} day={day} today={today} failed={failed} />
                <ChangeText contract={contract} trade={stock} />
                {stock?.time && <span className={s.item}>{stock.time}</span>}
            </p>
            {groups.map(g => (
                <section key={g.key}>
                    <div className={s.head}>
                        <h3 className={s.headTitle}>{g.label}</h3>
                        <p className={s.line}>{g.size}</p>
                    </div>
                    <ul className={s.list}>
                        {g.contracts.map(c => <FutureRow key={c.code} contract={c} answer={state.answers.get(c.code)} stock={stock} day={day} today={today} failed={failed} onOpen={open} />)}
                    </ul>
                </section>
            ))}
            <p className={s.line}>價差＝期貨最後成交價減現貨最後成交價。兩邊的成交時間可能差很多，價差只供參考。{adjustedText}</p>
        </div>
    );
}
