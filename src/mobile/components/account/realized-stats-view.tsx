// src/mobile/components/account/realized-stats-view.tsx — 已實現損益的勝率、平均賺賠、每日長條與每檔合計
//
// - 資料全部來自已查到的明細（lib/realized-stats），不發請求。
// - 每日長條：零線以上是賺、以下是賠，顏色用漲跌色（跟著使用者的紅漲綠跌設定），正負另以位置與文字的正負號區分。
//   只列有損益的日期。點一下或左右拖看某一天；鍵盤用左右鍵。
// - 遮蔽金額：圖上沒有金額刻度，選到的金額、無障礙文字與每日清單都遮蔽；長條只剩相對高低。

import { ChevronDown, ChevronRight } from 'lucide-react';
import { memo, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { maskMoney, usePrivacyMoney } from '../../../lib/privacy';
import { settleDateLabel } from '../../../lib/settle-date';
import { formatTwd, signDir } from '../../lib/account-format';
import type { RealizedPnlResult } from '../../lib/account-pnl';
import { realizedLookupCode, useContractName } from '../../lib/contract-names';
import { realizedStats, type DayPnl, type SymbolPnl } from '../../lib/realized-stats';
import * as styles from '../../styles/account.css';
import { Item } from './account-ui';

/** 每檔合計先顯示幾檔 */
export const SYMBOLS_SHOWN = 5;

/** 指標在圖上的水平位置 → 第幾天 */
export function dayIndexAt(x: number, width: number, count: number): number {
    if (!(width > 0) || count <= 0) return Math.max(0, count - 1);
    return Math.min(count - 1, Math.max(0, Math.floor((x / width) * count)));
}

const DailyChart = memo(function DailyChart({ days, privMoney }: { days: readonly DayPnl[]; privMoney: boolean }) {
    const [picked, setPicked] = useState<string | null>(null);
    const dragging = useRef(false);
    const found = days.findIndex(d => d.date === picked);
    const index = found >= 0 ? found : days.length - 1;
    const day = days[index]!;
    const top = Math.max(0, ...days.map(d => d.pnl));
    const bottom = Math.min(0, ...days.map(d => d.pnl));
    const span = top - bottom || 1;
    const zero = (top / span) * 100;
    const money = maskMoney(formatTwd(day.pnl, true), privMoney);
    const pick = (i: number) => setPicked(days[Math.min(days.length - 1, Math.max(0, i))]!.date);
    const pickAt = (e: PointerEvent<HTMLDivElement>) => {
        const box = e.currentTarget.getBoundingClientRect();
        pick(dayIndexAt(e.clientX - box.left, box.width, days.length));
    };
    const onKeyDown = (e: KeyboardEvent) => {
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: days.length - 1 }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        pick(next);
    };
    return (
        <div>
            <p className={styles.dayReadout} data-testid='pnl-day-readout'>
                <span>{settleDateLabel(day.date)} · {day.count} 筆</span>
                <span className={`${styles.pnlValue} ${styles.dir[signDir(day.pnl)]}`}>{money}</span>
            </p>
            <div
                className={styles.dayChart}
                role='slider'
                tabIndex={0}
                aria-label='每日已實現損益，左右移動看各天'
                aria-valuemin={1}
                aria-valuemax={days.length}
                aria-valuenow={index + 1}
                aria-valuetext={`${settleDateLabel(day.date)}，${money}，${day.count} 筆`}
                data-testid='pnl-day-chart'
                onKeyDown={onKeyDown}
                onPointerDown={e => { dragging.current = true; pickAt(e); }}
                onPointerMove={e => { if (dragging.current) pickAt(e); }}
                onPointerUp={() => { dragging.current = false; }}
                onPointerCancel={() => { dragging.current = false; }}
                onPointerLeave={() => { dragging.current = false; }}
            >
                {days.map((d, i) => (
                    <span key={d.date} className={styles.dayBand} data-selected={days.length > 1 && i === index ? 'true' : undefined} aria-hidden='true'>
                        {d.pnl !== 0 && (
                            <span
                                className={styles.dayBar[d.pnl > 0 ? 'up' : 'down']}
                                data-testid='pnl-day-bar'
                                style={d.pnl > 0
                                    ? { bottom: `${100 - zero}%`, height: `${(d.pnl / span) * 100}%` }
                                    : { top: `${zero}%`, height: `${(-d.pnl / span) * 100}%` }}
                            />
                        )}
                    </span>
                ))}
                <span className={styles.dayZero} style={{ top: `${zero}%` }} aria-hidden='true' />
            </div>
            <p className={styles.dayAxis} aria-hidden='true'>
                <span>{settleDateLabel(days[0]!.date)}</span>
                {days.length > 1 && <span>{settleDateLabel(days[days.length - 1]!.date)}</span>}
            </p>
        </div>
    );
});

function SymbolRow({ item, known, privMoney }: { item: SymbolPnl; known: string | null; privMoney: boolean }) {
    // 和明細列查同一個代碼：名稱快取共用，不會多查
    const name = useContractName(known ? item.code : realizedLookupCode(item.code, item.market), known);
    return (
        <div className={styles.pnlRow} data-testid='pnl-symbol-row'>
            <span className={styles.pnlCode}>
                <span className={styles.pnlName}>{name ?? item.code}</span>
                <span className={styles.pnlMeta}>{[name ? item.code : '', `${item.count} 筆，${item.wins} 筆賺`].filter(Boolean).join(' · ')}</span>
            </span>
            <span />
            <span className={`${styles.pnlValue} ${styles.dir[signDir(item.pnl)]}`}>{maskMoney(formatTwd(item.pnl, true), privMoney)}</span>
        </div>
    );
}

export function RealizedStatsView({ result, range, nameAt }: {
    result: RealizedPnlResult;
    /** 查詢區間（YYYY-MM-DD，含頭尾） */
    range: { begin: string; end: string };
    /** 某一列本身帶的商品名稱 */
    nameAt: (rowIndex: number) => string | null;
}) {
    const privMoney = usePrivacyMoney();
    const stats = useMemo(() => realizedStats(result), [result]);
    const [showDays, setShowDays] = useState(false);
    const [allSymbols, setAllSymbols] = useState(false);
    const signed = (n: number | null) => (n === null ? '—' : maskMoney(formatTwd(n, true), privMoney));
    const covered = range.begin === range.end ? range.begin : `${range.begin} ～ ${range.end}`;
    const flat = stats.counted - stats.wins - stats.losses;
    const symbols = allSymbols ? stats.symbols : stats.symbols.slice(0, SYMBOLS_SHOWN);
    return (
        <div data-testid='pnl-stats'>
            <h3 className={styles.subTitle}>統計</h3>
            <p className={styles.note} data-testid='pnl-stats-range'>期間 {covered}，已計入 {stats.counted} 筆</p>
            {stats.partial && <p className={styles.warning} role='status' data-testid='pnl-stats-partial'>有帳戶的明細不完整，和券商合計對不上，統計只含查到的明細。</p>}
            {stats.excluded > 0 && <p className={styles.note} role='status' data-testid='pnl-stats-excluded'>{stats.excluded} 筆缺手續費或期交稅，算不出淨損益，沒有計入。</p>}
            {stats.counted > 0 && (
                <>
                    <dl className={styles.kv}>
                        <Item term='勝率' testId='pnl-win-rate'>
                            {stats.winRate!.toFixed(0)}%（{stats.wins} 賺 {stats.losses} 賠{flat > 0 ? ` ${flat} 平` : ''}）
                        </Item>
                        <Item term='平均賺' className={styles.dir[signDir(stats.avgWin)]} testId='pnl-avg-win'>{signed(stats.avgWin)}</Item>
                        <Item term='平均賠' className={styles.dir[signDir(stats.avgLoss)]} testId='pnl-avg-loss'>{signed(stats.avgLoss)}</Item>
                    </dl>
                    <p className={styles.note}>依券商的損益列計算，一次賣出可能分成好幾筆。金額已扣手續費與稅。</p>
                </>
            )}
            {stats.days.length > 0 && (
                <>
                    <h3 className={styles.subTitle}>每日損益（只列有損益的日期）</h3>
                    <DailyChart days={stats.days} privMoney={privMoney} />
                    {stats.undated > 0 && <p className={styles.note}>{stats.undated} 筆沒有日期，沒有列入每日損益。</p>}
                    <button type='button' className={styles.toggleRow} aria-expanded={showDays} onClick={() => setShowDays(v => !v)} data-testid='pnl-days-toggle'>
                        {showDays ? <ChevronDown size={16} aria-hidden='true' /> : <ChevronRight size={16} aria-hidden='true' />}
                        每日清單（{stats.days.length} 天）
                    </button>
                    {showDays && (
                        <dl className={styles.kv} data-testid='pnl-days'>
                            {[...stats.days].reverse().map(d => (
                                <Item key={d.date} term={`${settleDateLabel(d.date)} · ${d.count} 筆`} className={styles.dir[signDir(d.pnl)]}>{signed(d.pnl)}</Item>
                            ))}
                        </dl>
                    )}
                </>
            )}
            {stats.symbols.length > 0 && (
                <>
                    <h3 className={styles.subTitle}>依商品加總</h3>
                    <div data-testid='pnl-symbols'>
                        {symbols.map(s => <SymbolRow key={s.key} item={s} known={nameAt(s.rowIndex)} privMoney={privMoney} />)}
                    </div>
                    {stats.symbols.length > SYMBOLS_SHOWN && (
                        <button type='button' className={styles.toggleRow} aria-expanded={allSymbols} onClick={() => setAllSymbols(v => !v)} data-testid='pnl-symbols-toggle'>
                            {allSymbols ? <ChevronDown size={16} aria-hidden='true' /> : <ChevronRight size={16} aria-hidden='true' />}
                            {allSymbols ? `只看前 ${SYMBOLS_SHOWN} 檔` : `全部 ${stats.symbols.length} 檔`}
                        </button>
                    )}
                </>
            )}
            <h3 className={styles.subTitle}>明細</h3>
        </div>
    );
}
