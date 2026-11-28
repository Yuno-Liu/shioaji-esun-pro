// src/mobile/components/tw-position-detail.tsx — 永豐台股持倉的庫存明細（持倉卡片展開區；延遲載入的獨立 chunk）
//
// 持倉頁（routes/positions-page）只在使用者按「庫存明細」時以 retryableLazy 載入本模組並掛載；掛載時查一次
// fetchTwPositionDetail（lib/tw-account-detail），之後只有使用者按「重試」才再查。欄位比照桌面 TwPositionDetail：
// - 股票：成交日、條件、股數（unit=Share 以「張＋股」；sidecar 不支援 unit 時券商以張計、零股截成 0，顯示張數並附說明）、
//   成交價、現價、損益、手續費；融資金額、擔保品、利息、除權息只在該筆有值時顯示。
// - 期貨／選擇權：成交日、方向、口數（原始口數）、成交價、現價、損益、手續費。
// 遮蔽：數量、成交價（＝成本價）、損益、手續費與各金額比照同頁成本欄位以 maskMoney；現價不遮蔽（同持倉列）。
// 樣式沿用 positions.css 的明細島（detail／lot），不新增樣式檔。只讀，沒有下單或平倉入口（規格 S1）。

import { maskMoney, usePrivacyMoney } from '../../lib/privacy';
import {
    fetchTwPositionDetail,
    twCondLabel,
    type TwFuturePositionDetail,
    type TwMarket,
    type TwPositionDetail as TwPositionDetailRow,
    type TwPositionKey,
    type TwStockPositionDetail,
} from '../../lib/tw-account-detail';
import type { Account } from '../../lib/types/portfolio';
import { fmtPrice, fmtSigned } from '../../lib/utils/format';
import { fmtStockLots } from '../lib/num-format';
import * as styles from '../styles/positions.css';
import { TwDetailStatus, useTwDetailQuery } from './tw-detail-status';

export const TW_POSITION_DETAIL_TEXT = {
    what: '庫存明細',
    commonUnitNote: '券商庫存明細以「張」計，未滿 1 張的零股不列股數；合計以持倉列為準。',
    snapshotNote: '券商查詢當下的逐筆庫存；持倉列的現價與損益是即時行情推估。',
} as const;

const toneOf = (v: number): 'up' | 'down' | 'flat' => (v > 0 ? 'up' : v < 0 ? 'down' : 'flat');
// 期貨手續費可能有小數（SDK 為 f64）：保留到 2 位，整數不顯示小數（同桌面）
const amount = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });

function Item({ label, value, className, testId }: { label: string; value: string; className?: string; testId?: string }) {
    return (
        <div className={styles.detailItem}>
            <dt className={styles.detailLabel}>{label}</dt>
            <dd className={`${styles.detailValue}${className ? ` ${className}` : ''}`} data-testid={testId}>{value}</dd>
        </div>
    );
}

export function TwPositionDetail({ account, market, row }: { account: Account; market: TwMarket; row: TwPositionKey }) {
    const privMoney = usePrivacyMoney();
    const query = useTwDetailQuery<TwPositionDetailRow>(() => fetchTwPositionDetail(account, market, row));
    const rows = query.data;
    return (
        <div className={styles.detail} data-testid='tw-position-detail'>
            <TwDetailStatus query={query} what={TW_POSITION_DETAIL_TEXT.what} market={market} />
            {!query.loading && query.error === null && rows && rows.length > 0 && (
                <>
                    <h3 className={styles.detailTitle}>券商庫存明細（{rows.length} 筆）</h3>
                    <p className={styles.detailNote}>{TW_POSITION_DETAIL_TEXT.snapshotNote}</p>
                    {market === 'S'
                        ? <StockLots rows={rows as TwStockPositionDetail[]} privMoney={privMoney} />
                        : <FutureLots rows={rows as TwFuturePositionDetail[]} privMoney={privMoney} />}
                </>
            )}
        </div>
    );
}

function StockLots({ rows, privMoney }: { rows: TwStockPositionDetail[]; privMoney: boolean }) {
    const m = (text: string) => maskMoney(text, privMoney);
    // unit=Share（SDK 1.8.0b2 起）：股數，以「張＋股」；否則券商以張回傳、零股截成 0，另附說明
    const shares = rows.every(d => d.unit === 'Share');
    return (
        <>
            <ul className={styles.lotList} data-testid='tw-position-lots'>
                {rows.map((d, i) => (
                    <li key={`${d.date}:${d.dseq}:${i}`} className={styles.lot} data-testid='tw-position-lot'>
                        <div className={styles.lotHead}>
                            <span data-testid='tw-lot-date'>{d.date || '—'}</span>
                            <span className={styles.tag} data-testid='tw-lot-cond'>{twCondLabel(d.cond)}</span>
                        </div>
                        <dl className={styles.detailGrid}>
                            {shares
                                ? <Item label='股數' value={m(fmtStockLots(Math.abs(d.quantity)))} testId='tw-lot-qty' />
                                : <Item label='數量' value={m(d.quantity > 0 ? `${d.quantity.toLocaleString('en-US')} 張` : '未滿 1 張')} testId='tw-lot-qty' />}
                            <Item label='成交價' value={m(fmtPrice(d.price))} testId='tw-lot-price' />
                            <Item label='現價' value={fmtPrice(d.last_price)} testId='tw-lot-last' />
                            <Item label='損益' value={m(fmtSigned(d.pnl, 0))} className={styles.tone[toneOf(d.pnl)]} testId='tw-lot-pnl' />
                            <Item label='手續費' value={m(amount(d.fee))} testId='tw-lot-fee' />
                            {d.margintrading_amt !== 0 && <Item label='融資金額' value={m(amount(d.margintrading_amt))} testId='tw-lot-margin' />}
                            {d.collateral !== 0 && <Item label='擔保品' value={m(amount(d.collateral))} testId='tw-lot-collateral' />}
                            {d.interest !== 0 && <Item label='利息' value={m(amount(d.interest))} testId='tw-lot-interest' />}
                            {d.ex_dividends !== 0 && <Item label='除權息' value={m(amount(d.ex_dividends))} testId='tw-lot-dividend' />}
                        </dl>
                    </li>
                ))}
            </ul>
            {!shares && <p className={styles.detailNote} data-testid='tw-lot-unit-note'>{TW_POSITION_DETAIL_TEXT.commonUnitNote}</p>}
        </>
    );
}

function FutureLots({ rows, privMoney }: { rows: TwFuturePositionDetail[]; privMoney: boolean }) {
    const m = (text: string) => maskMoney(text, privMoney);
    return (
        <ul className={styles.lotList} data-testid='tw-position-lots'>
            {rows.map((d, i) => (
                <li key={`${d.date}:${d.dseq}:${i}`} className={styles.lot} data-testid='tw-position-lot'>
                    <div className={styles.lotHead}>
                        <span data-testid='tw-lot-date'>{d.date || '—'}</span>
                        <span className={styles.lotSide[d.direction === 'Buy' ? 'long' : 'short']} data-testid='tw-lot-side'>{d.direction === 'Buy' ? '多' : '空'}</span>
                    </div>
                    <dl className={styles.detailGrid}>
                        <Item label='口數（原始）' value={m(`${d.quantity}（${d.entry_quantity}）口`)} testId='tw-lot-qty' />
                        <Item label='成交價' value={m(fmtPrice(d.price))} testId='tw-lot-price' />
                        <Item label='現價' value={fmtPrice(d.last_price)} testId='tw-lot-last' />
                        <Item label='損益' value={m(fmtSigned(d.pnl, 0))} className={styles.tone[toneOf(d.pnl)]} testId='tw-lot-pnl' />
                        <Item label='手續費' value={m(amount(d.fee))} testId='tw-lot-fee' />
                    </dl>
                </li>
            ))}
        </ul>
    );
}
