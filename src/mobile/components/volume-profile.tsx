// src/mobile/components/volume-profile.tsx — 分價量表：當日每個價位的成交量與內外盤（設計規格 §7.3「分價」）
//
// - 資料：lib/line-flow 的 retainVolumeProfile，和走勢副圖同一次下載、同一份快取；之後由即時成交累加。
//   顯示哪一天跟著圖表（lib/chart-day）：盤前、晚上、週末、連假是最近一個交易日，並寫出日期。
// - 每秒最多重繪一次，只重繪這個元件；隱藏時釋放、不重繪。
// - 加總和當日總量（即時累計量、同一天的快照）核對：少了就寫少幾張並可重新讀取，沒有總量可以核對也直接寫。
//   快照和即時成交到的時間有先後，差額持續 SHORT_SETTLE_MS 才說少了。
//   成交訂閱中斷過就不說相符，要等下一筆成交、接回來之後才讀的快照，或重新下載才能證實。
// - 唯讀：點列沒有作用，不開也不填下單面板。

import { memo, useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { isOldFrame, subscribeFeeds } from '../../lib/book-continuity';
import { getMarketSnapshot, subscribeMarketSnapshots } from '../../lib/market-snapshot-store';
import { retainQuote } from '../../lib/quote-ownership';
import { getQuote, getStreamStatus, subscribeStatusStore } from '../../lib/stream';
import { realTrade } from '../../lib/trial-frame';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import { nowWallClockUtc } from '../../lib/utils/kbars';
import { clearChartDay, useChartDay, useChartDayRetry } from '../lib/chart-day';
import { dateDigits, dateOfWallClock, dayStartUtc, retainVolumeProfile, tickSecondsOfDay, type VolumeProfileHandle } from '../lib/line-flow';
import { fmtInt, formatNumber, formatToTick } from '../lib/num-format';
import { headerQuote } from '../lib/quote-display';
import { averagePrice, checkTotal, profileRows, rowOfPrice, topPrice } from '../lib/volume-profile';
import { srOnly } from '../styles/primitives.css';
import * as trade from '../styles/trade.css';
import * as styles from '../styles/volume-profile.css';
import { InlineNote } from '../ui/inline-note';
import { Skeleton } from '../ui/skeleton';

/** 重繪間隔 */
export const PROFILE_REPAINT_MS = 1000;
/** 總量的差額持續這麼久才說資料少了 */
export const SHORT_SETTLE_MS = 3000;

/** 交易時間（含盤後定價）：這段時間行情中斷過才提醒 */
const TRADING_SOD = [9 * 3600, 14.5 * 3600 + 300] as const;

const pctText = (part: number, whole: number): string => {
    if (!(whole > 0)) return '—';
    const p = (part / whole) * 100;
    return p > 0 && p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`;
};

/** '2026-12-24' → '12/24（四）' */
function dayText(day: string): string {
    const week = '日一二三四五六'[new Date(dayStartUtc(dateDigits(day)) * 1000).getUTCDay()]!;
    return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}（${week}）`;
}

function clockText(sod: number): string {
    const p = (n: number) => String(Math.floor(n)).padStart(2, '0');
    return `${p(sod / 3600)}:${p((sod % 3600) / 60)}:${p(sod % 60)}`;
}

const width = (part: number, whole: number) => `${whole > 0 ? (part / whole) * 100 : 0}%`;

interface RowProps {
    low: string;
    /** 合併多檔時的最高價；沒有合併時 null */
    high: string | null;
    total: number;
    outer: number;
    inner: number;
    /** 最長的那一列 */
    max: number;
    dayTotal: number;
    /** 標示，以「、」相連（字串：沒變時不重繪） */
    marks: string;
}

const Row = memo(function Row({ low, high, total, outer, inner, max, dayTotal, marks }: RowProps) {
    return (
        <li className={styles.row} data-testid='volume-profile-row'>
            <span className={styles.price}>{low}{high !== null && <>–<wbr />{high}</>}</span>
            <span className={styles.bar} aria-hidden='true'>
                <span className={styles.barTotal} style={{ width: width(total, max) }}>
                    <span className={styles.barOuter} style={{ width: width(outer, total) }} />
                    <span className={styles.barInner} style={{ width: width(inner, total) }} />
                </span>
            </span>
            <span className={styles.num}>{fmtInt(total)}<span className={srOnly}> 張</span></span>
            <span className={styles.num}>{pctText(total, dayTotal)}</span>
            <span className={styles.detail}>
                <span className={trade.dirText.up}>外 {fmtInt(outer)}</span>
                <span className={trade.dirText.down}>內 {fmtInt(inner)}</span>
                {marks !== '' && marks.split('、').map(m => <span key={m} className={styles.mark}>{m}</span>)}
            </span>
        </li>
    );
});

/** 這一刻的現價：報價（成交或快照）是同一天的才用；沒有時用資料裡的最後一筆，標示也不同 */
function currentPrice(code: string, contract: ContractInfo, digits: string, last: number | null): { price: number | null; label: string } {
    const trade = realTrade(getQuote(code));
    const snapshot = getMarketSnapshot(contract);
    const q = headerQuote({ reference: undefined, tick: trade, snapshot });
    const day = q.source === 'tick' ? trade?.date : q.source === 'snapshot' ? snapshot?.datetime : undefined;
    return day && dateDigits(day) === digits ? { price: q.price, label: '現價' } : { price: last, label: '最後成交' };
}

export function VolumeProfile({ code, contract, active }: { code: string; contract: ContractInfo; active: boolean }) {
    const day = useChartDay(code);
    const retryDay = useChartDayRetry(code);
    const [, repaint] = useReducer((n: number) => n + 1, 0);
    const handleRef = useRef<VolumeProfileHandle | null>(null);
    // 合約快取更新會換物件參照；只在商品真的改變時重新接上
    const contractRef = useRef(contract);
    contractRef.current = contract;
    /** 最近一份快照，與收到它時的成交訂閱段落（打開前就有的不知道，記 null） */
    const readRef = useRef<{ snapshot: Snapshot | undefined; feed: string | null }>({ snapshot: undefined, feed: null });
    /** 剛讀過就按重新讀取：說明還要等多久，時間到自己消失 */
    const [wait, setWait] = useState(0);
    useEffect(() => {
        if (wait <= 0) return undefined;
        const timer = setTimeout(() => setWait(0), wait);
        return () => clearTimeout(timer);
    }, [wait]);

    useLayoutEffect(() => {
        if (!active || !day) return undefined;
        const ct = contractRef.current;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let paintedAt = Date.now();
        const paint = () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            paintedAt = Date.now();
            repaint();
        };
        const schedule = () => {
            timer ??= setTimeout(paint, Math.min(PROFILE_REPAINT_MS, Math.max(0, paintedAt + PROFILE_REPAINT_MS - Date.now())));
        };
        const releaseQuote = retainQuote(ct, 'Tick');
        // 讀取狀態改變馬上顯示；只有成交才等下一秒
        let status = '';
        const handle = retainVolumeProfile(ct, day, () => {
            const s = handleRef.current?.get();
            const next = s ? `${s.status}|${s.busy}` : '';
            if (next === status) {
                schedule();
                return;
            }
            status = next;
            paint();
        });
        handleRef.current = handle;
        status = `${handle.get().status}|${handle.get().busy}`;
        readRef.current = { snapshot: getMarketSnapshot(ct), feed: null };
        const offSnapshot = subscribeMarketSnapshots(() => {
            const next = getMarketSnapshot(ct);
            if (next !== readRef.current.snapshot) readRef.current = { snapshot: next, feed: handle.get().feed };
            schedule();
        });
        const offFeeds = subscribeFeeds(schedule);
        const offStatus = subscribeStatusStore(schedule);
        setWait(0);
        repaint();
        return () => {
            offSnapshot();
            offFeeds();
            offStatus();
            handle.release();
            releaseQuote();
            handleRef.current = null;
            if (timer !== null) clearTimeout(timer);
        };
    }, [active, day, code]);

    const snap = active ? handleRef.current?.get() : undefined;
    const digits = day ? dateDigits(day) : '';
    const p = snap?.profile;
    const snapshot = snap ? getMarketSnapshot(contract) : undefined;
    const connected = getStreamStatus() === 'live';
    const read = readRef.current;
    const check = snap?.status === 'ready' && p
        ? checkTotal({
            sum: p.total,
            lastSod: p.lastSod,
            liveTotal: snap.liveTotal,
            liveSod: snap.liveSod,
            liveSure: connected && snap.liveSure,
            snapshot: snapshot?.datetime && dateDigits(snapshot.datetime) === digits ? { total: snapshot.total_volume, sod: tickSecondsOfDay(snapshot.datetime) } : null,
            snapshotSure: snap.dayDone || (connected && (snap.complete || (read.snapshot === snapshot && read.feed !== null && read.feed === snap.feed))),
        })
        : null;

    // 差額持續一段時間才算；第一次確定少了時，離上次下載夠久就自動重抓一次（每次打開最多一次）
    const off = check?.kind === 'short' || check?.kind === 'over';
    // 一段時間還不能核對：說明並可重新讀取，不自動重抓
    const unsure = check?.kind === 'unknown' && p !== undefined && p.total > 0;
    const [settled, setSettled] = useState(false);
    useEffect(() => {
        if (!off && !unsure) return undefined;
        const timer = setTimeout(() => {
            setSettled(true);
            if (off) handleRef.current?.missing();
        }, SHORT_SETTLE_MS);
        return () => { clearTimeout(timer); setSettled(false); };
    }, [off, unsure]);

    if (!active) return null;

    const reload = () => {
        setWait(handleRef.current?.reload() ?? 0);
        repaint();
    };
    const action = { label: snap?.busy ? '讀取中…' : '重新讀取', onClick: reload, disabled: snap?.busy === true, testId: 'volume-profile-reload' };
    const wrap = (children: ReactNode) => <div className={styles.root} data-testid='volume-profile'>{children}</div>;
    const waitNote = wait > 0 && <p className={styles.line} role='status' data-testid='volume-profile-wait'>剛才讀過了，請 {Math.ceil(wait / 1000)} 秒後再試</p>;

    if (!day && retryDay) {
        return wrap(
            <InlineNote tone='warn' role='status' testId='volume-profile-day-unknown' action={{ label: '重試', onClick: () => { clearChartDay(code); retryDay(); }, testId: 'volume-profile-day-retry' }}>
                圖表沒有資料，還不知道最近一個交易日是哪一天
            </InlineNote>,
        );
    }
    if (!day || !snap || !p || snap.status === 'loading') return wrap(<Skeleton label='分價載入中…' rows={5} testId='volume-profile-loading' />);
    if (snap.status === 'error') {
        return wrap(
            <>
                <InlineNote tone='warn' role='alert' testId='volume-profile-error' action={{ ...action, label: '重試' }}>
                    {snap.quota ?? `${dayText(day)}的成交讀取失敗`}
                </InlineNote>
                {waitNote}
            </>,
        );
    }

    const now = nowWallClockUtc();
    const today = dateOfWallClock(now) === day;
    const sod = now % 86400;
    const { rows, ticksPerRow } = profileRows(p, contract);
    const top = topPrice(p);
    const avg = averagePrice(p);
    const current = currentPrice(code, contract, digits, p.lastPrice);
    const marks = rows.map((): string[] => []);
    const mark = (i: number, text: string) => { marks[i]?.push(text); };
    mark(rowOfPrice(rows, current.price), current.label);
    mark(rowOfPrice(rows, top?.price ?? null), '最大量');
    mark(rowOfPrice(rows, avg, true), '均價');
    const max = rows.reduce((m, r) => Math.max(m, r.total), 0);
    const neutral = p.total - p.outer - p.inner;
    const broken = today && sod >= TRADING_SOD[0] && sod <= TRADING_SOD[1] && isOldFrame(realTrade(getQuote(code)));
    const price = (v: number) => formatToTick(contract, v);

    return wrap(
        <>
            <p className={styles.line} data-testid='volume-profile-day'>
                <strong className={styles.strong}>{dayText(day)}</strong>
                {!today && <span>最近一個交易日</span>}
                {p.total > 0 && <span>資料到 {clockText(p.lastSod)}</span>}
            </p>
            {p.total > 0 && avg !== null && top && (
                <>
                    <p className={styles.line} data-testid='volume-profile-total'>
                        <strong className={styles.strong}>合計 {fmtInt(p.total)} 張</strong>
                        {check?.kind === 'match' && <span>和當日總量相符</span>}
                        {check?.kind === 'unknown' && <span>還沒有總量可以核對</span>}
                        {off && !settled && <span>正在核對總量…</span>}
                    </p>
                    <p className={styles.line}>
                        <span>均價 {formatNumber(avg, 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                        <span>量最大 {price(top.price)}（{fmtInt(top.total)} 張）</span>
                    </p>
                    <p className={styles.line} data-testid='volume-profile-sides'>
                        <span className={trade.dirText.up}>外盤 {fmtInt(p.outer)} 張 {pctText(p.outer, p.total)}</span>
                        <span className={trade.dirText.down}>內盤 {fmtInt(p.inner)} 張 {pctText(p.inner, p.total)}</span>
                        {neutral > 0 && <span>不分內外 {fmtInt(neutral)} 張（開盤、收盤集合競價與盤後定價等）</span>}
                    </p>
                    {ticksPerRow > 1 && <p className={styles.line} data-testid='volume-profile-grouped'>價位較多，每列合併 {ticksPerRow} 檔</p>}
                </>
            )}
            {off && settled && check && 'diff' in check && (
                <InlineNote tone='warn' role='status' testId='volume-profile-missing' action={action}>
                    {check.kind === 'short'
                        ? `資料少了 ${fmtInt(check.diff)} 張（當日總量 ${fmtInt(check.total)} 張）`
                        : `資料比當日總量多 ${fmtInt(check.diff)} 張，可能重複計算`}
                </InlineNote>
            )}
            {snap.reloadFailed && (
                <InlineNote tone='warn' role='status' testId='volume-profile-reload-failed'>{snap.quota ?? '重新讀取失敗，以下是之前的資料'}</InlineNote>
            )}
            {broken && check?.kind !== 'match' && (
                <InlineNote tone='warn' role='status' testId='volume-profile-broken' action={unsure && settled ? action : undefined}>行情剛才中斷過，要等下一筆成交才知道有沒有漏</InlineNote>
            )}
            {unsure && settled && !broken && (
                <InlineNote tone='info' role='status' testId='volume-profile-unsure' action={action}>還不能確認有沒有漏掉成交</InlineNote>
            )}
            {waitNote}
            {rows.length === 0
                ? <p className={trade.emptyText}>{today ? '今日尚無成交' : `沒有查到 ${dayText(day)}的成交`}</p>
                : (
                    <>
                        <div className={styles.head} aria-hidden='true'>
                            <span>價格</span>
                            <span>外／內</span>
                            <span className={styles.num}>張</span>
                            <span className={styles.num}>占比</span>
                        </div>
                        <ul className={styles.list} aria-label='分價量表，價格由高到低'>
                            {rows.map((r, i) => (
                                <Row
                                    key={r.low}
                                    low={price(r.low)}
                                    high={ticksPerRow > 1 && r.high > r.low ? price(r.high) : null}
                                    total={r.total}
                                    outer={r.outer}
                                    inner={r.inner}
                                    max={max}
                                    dayTotal={p.total}
                                    marks={marks[i]!.join('、')}
                                />
                            ))}
                        </ul>
                    </>
                )}
        </>,
    );
}
