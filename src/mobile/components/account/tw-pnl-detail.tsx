// src/mobile/components/account/tw-pnl-detail.tsx — 永豐已實現損益列的沖銷明細（已實現損益卡展開區；延遲載入的獨立 chunk）
//
// 已實現損益卡（realized-pnl-card）只在使用者按「沖銷明細」時以 retryableLazy 載入本模組並掛載；掛載時查一次
// fetchTwProfitDetail（lib/tw-account-detail），之後只有使用者按「重試」才再查。欄位比照桌面 TwPnlDetail：
// - 股票：原成交日、條件、股數（張＋股）、原成交價、成本、手續費、交易稅；利息、融券手續費、除權息、償還融資、
//   退還擔保品、退還保證金只在該筆有值時顯示。
// - 期貨／選擇權：開倉日、方向、口數、開倉價、平倉價、損益、手續費、交易稅。
//
// 單位（已查證）：手機的已實現損益列來自 fetchProfitLoss(market, account, begin, end)，沒帶 unit → 股票 quantity 是「張」
// （零股可能是小數或 0）。fetchTwProfitDetail 以列的日期（twIsoDate：YYYYMMDD／YYYY-MM-DD 皆可）重查「當天」、
// 股票帶 unit=Share，再以 sameRealizedRow 找回同一列；股票比對的是 代碼、日期、損益、dseq、seqno、條件、成交價，
// 不比 quantity；期貨會比 quantity，但期貨兩次查詢都不帶 unit（口數）。所以手機的列不需換算單位即可對上，
// twProfitRowOf 只去掉手機附加的 market／accountKey 欄位（測試 tw-pnl-detail.test 以張數列與零股列證明）。
// 遮蔽：數量、原成交價（成本）、成本、損益、手續費與各金額以 maskMoney；平倉價不遮蔽。只讀，沒有下單入口（規格 S1）。

import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import type { ProfitLoss } from '../../../lib/shioaji';
import {
    fetchTwProfitDetail,
    twCondLabel,
    type TwFutureProfitDetail,
    type TwMarket,
    type TwProfitDetail,
    type TwStockProfitDetail,
} from '../../../lib/tw-account-detail';
import type { Account } from '../../../lib/types/portfolio';
import { fmtPrice, fmtSigned } from '../../../lib/utils/format';
import { signDir } from '../../lib/account-format';
import type { RealizedPnlRow } from '../../lib/account-pnl';
import { fmtStockLots } from '../../lib/num-format';
import * as styles from '../../styles/account.css';
import { TwDetailStatus, useTwDetailQuery } from '../tw-detail-status';
import { Item } from './account-ui';

export const TW_PNL_DETAIL_TEXT = {
    what: '沖銷明細',
} as const;

/** 手機列 → lib 的 ProfitLoss：去掉手機附加的 market／accountKey（數量單位不需換算，見檔頭） */
export function twProfitRowOf(row: RealizedPnlRow): ProfitLoss {
    const copy: Partial<RealizedPnlRow> = { ...row };
    delete copy.market;
    delete copy.accountKey;
    return copy as ProfitLoss;
}

// 期貨手續費／稅可能有小數（SDK 為 f64）：保留到 2 位，整數不顯示小數（同桌面）
const amount = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });

export function TwPnlDetail({ account, market, row }: { account: Account; market: TwMarket; row: RealizedPnlRow }) {
    const privMoney = usePrivacyMoney();
    const query = useTwDetailQuery<TwProfitDetail>(() => fetchTwProfitDetail(account, market, twProfitRowOf(row)));
    const rows = query.data;
    return (
        <div className={styles.detailBox} data-testid='pnl-tw-detail'>
            <TwDetailStatus query={query} what={TW_PNL_DETAIL_TEXT.what} market={market} />
            {!query.loading && query.error === null && rows && rows.length > 0 && (market === 'S'
                ? <StockCloses rows={rows as TwStockProfitDetail[]} privMoney={privMoney} />
                : <FutureCloses rows={rows as TwFutureProfitDetail[]} privMoney={privMoney} />)}
        </div>
    );
}

function StockCloses({ rows, privMoney }: { rows: TwStockProfitDetail[]; privMoney: boolean }) {
    const m = (text: string) => maskMoney(text, privMoney);
    return (
        <>
            {rows.map((d, i) => (
                <div key={`${d.date}:${d.dseq}:${i}`} className={styles.fillCard} data-testid='pnl-tw-close'>
                    <div className={styles.fillHead}>
                        <span data-testid='pnl-tw-date'>原成交日 {d.date || '—'}</span>
                        <span data-testid='pnl-tw-cond'>{twCondLabel(d.cond)}</span>
                    </div>
                    <dl className={styles.kv}>
                        <Item term='股數' testId='pnl-tw-qty'>{m(fmtStockLots(Math.abs(d.quantity)))}</Item>
                        <Item term='原成交價' testId='pnl-tw-price'>{m(fmtPrice(d.price))}</Item>
                        <Item term='成本' testId='pnl-tw-cost'>{m(amount(d.cost))}</Item>
                        <Item term='手續費' testId='pnl-tw-fee'>{m(amount(d.fee))}</Item>
                        <Item term='交易稅' testId='pnl-tw-tax'>{m(amount(d.tax))}</Item>
                        {d.interest !== 0 && <Item term='利息' testId='pnl-tw-interest'>{m(amount(d.interest))}</Item>}
                        {d.shortselling_fee !== 0 && <Item term='融券手續費' testId='pnl-tw-short-fee'>{m(amount(d.shortselling_fee))}</Item>}
                        {d.ex_dividend_amt !== 0 && <Item term='除權息' testId='pnl-tw-dividend'>{m(amount(d.ex_dividend_amt))}</Item>}
                        {d.rep_margintrading_amt !== 0 && <Item term='償還融資' testId='pnl-tw-rep-margin-amt'>{m(amount(d.rep_margintrading_amt))}</Item>}
                        {d.rep_collateral !== 0 && <Item term='退還擔保品' testId='pnl-tw-rep-collateral'>{m(amount(d.rep_collateral))}</Item>}
                        {d.rep_margin !== 0 && <Item term='退還保證金' testId='pnl-tw-rep-margin'>{m(amount(d.rep_margin))}</Item>}
                    </dl>
                </div>
            ))}
        </>
    );
}

function FutureCloses({ rows, privMoney }: { rows: TwFutureProfitDetail[]; privMoney: boolean }) {
    const m = (text: string) => maskMoney(text, privMoney);
    return (
        <>
            {rows.map((d, i) => (
                <div key={`${d.date}:${d.dseq}:${i}`} className={styles.fillCard} data-testid='pnl-tw-close'>
                    <div className={styles.fillHead}>
                        <span data-testid='pnl-tw-date'>開倉日 {d.entry_date || '—'}</span>
                        <span className={styles.dir[d.direction === 'Buy' ? 'up' : 'down']} data-testid='pnl-tw-side'>{d.direction === 'Buy' ? '多' : '空'}</span>
                    </div>
                    <dl className={styles.kv}>
                        <Item term='口數' testId='pnl-tw-qty'>{m(`${Math.abs(d.quantity)} 口`)}</Item>
                        <Item term='開倉價' testId='pnl-tw-price'>{m(fmtPrice(d.entry_price))}</Item>
                        <Item term='平倉價' testId='pnl-tw-cover'>{fmtPrice(d.cover_price)}</Item>
                        <Item term='損益' className={styles.dir[signDir(d.pnl)]} testId='pnl-tw-pnl'>{m(fmtSigned(d.pnl, 0))}</Item>
                        <Item term='手續費' testId='pnl-tw-fee'>{m(amount(d.fee))}</Item>
                        <Item term='交易稅' testId='pnl-tw-tax'>{m(amount(d.tax))}</Item>
                    </dl>
                </div>
            ))}
        </>
    );
}
