// src/mobile/components/market/index-overview-model.ts — 大盤（加權、櫃買）的純資料邏輯（無 React、無請求）
//
// 資料有三個來源，更新時間各自不同：即時指數報價（數值、成交金額、漲跌家數）、指數快照（數值、成交金額）、成分股貢獻。
// 規則：
// - 一個畫面只用一個交易日：取有資料的最新一天，其他天的部分一律當作還沒有資料（不拿昨天的家數配今天的指數）。
// - 沒有資料就是 null，不補 0：開盤前伺服器可能送家數全 0，也算沒有。
// - 每個部分都帶自己的資料時間；沒有日期或時間的資料不用（說不出是哪一天的）。
// - 收盤後不再有新資料：還是盤中的部分要說不是收盤結果；比指數舊的部分也要說（成分股 13:30 就是收盤結果，不用說）。
// - 指數快照沒有漲跌家數；收盤後才開 App 時用 lib/index-close-quote 存下的收盤報價，而且要是同一天的。

import { breadthOf } from '../../../lib/index-breadth';
import { parseCalculatedAtNs } from '../../../lib/index-components';
import { INDEX_CLOSE_TIME, tradingDate } from '../../../lib/index-volume';
import type { IcProjection, IcProjectionState, IcRankingEntry, Snapshot, SseIndexQuote } from '../../../lib/types/market';
import { taipeiClock } from '../../lib/taipei-clock';

/** 拉抬、壓低各列幾檔 */
export const CONTRIBUTION_ROWS = 8;

/** 伺服器只接受這兩組排序的前 25 名（其他數量會被拒絕），畫面再取前 CONTRIBUTION_ROWS 檔 */
export const LIFT: IcProjection = { kind: 'ranking', target: 'component', metric: 'contribution', order: 'positive_desc', limit: 25 };
export const DRAG: IcProjection = { kind: 'ranking', target: 'component', metric: 'contribution', order: 'negative_asc', limit: 25 };

/** 開盤中超過這麼久沒有新資料就說明（指數約 5 秒一筆） */
export const OVERVIEW_QUIET_MS = 60_000;

interface Stamp {
    /** 交易日 YYYY-MM-DD */
    day: string;
    /** HH:MM:SS */
    time: string;
}

export interface IndexFigures extends Stamp {
    value: number;
    change: number | null;
    pct: number | null;
    /** 成交金額（元） */
    amount: number | null;
    /** 預估全日成交金額（元） */
    estimate: number | null;
}

export interface BreadthView extends Stamp {
    up: number;
    flat: number;
    down: number;
    total: number;
    limitUp: number | null;
    limitDown: number | null;
}

export interface ContributionView extends Stamp {
    rows: IcRankingEntry[];
    simtrade: boolean;
    /** 收盤結果，但伺服器沒有給真正的時間（time 填 13:30:00，畫面寫「收盤」） */
    closed: boolean;
}

const positive = (v: string | number | null | undefined): number | null => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
};

const TIME_RE = /(\d{2}:\d{2}:\d{2})/;

function stamp(date: string | undefined, time: string | undefined): Stamp | null {
    const day = tradingDate(date);
    const clock = TIME_RE.exec(time ?? '')?.[1];
    return day && clock ? { day, time: clock } : null;
}

/** 開盤：這之前的指數報價是昨收，還不是今天的指數 */
const OPEN_TIME = '09:00:00';

const order = (s: Stamp) => `${s.day} ${s.time}`;

function figures(at: Stamp, value: number, reference: number, amount: number | null, estimate: number | null): IndexFigures {
    const change = Number.isFinite(reference) && reference > 0 ? value - reference : null;
    return { ...at, value, change, pct: change === null ? null : (change / reference) * 100, amount, estimate };
}

/** 指數數值與成交金額：即時報價與快照取時間較新的一筆；同時間用即時的 */
export function figuresOf(quote: SseIndexQuote | undefined, snapshot: Snapshot | undefined): IndexFigures | null {
    const quoteAt = quote ? stamp(quote.date, quote.time) : null;
    const liveAt = quoteAt && quoteAt.time >= OPEN_TIME ? quoteAt : null;
    const liveValue = positive(quote?.close);
    const snapAt = snapshot ? stamp(snapshot.datetime, snapshot.datetime?.slice(10)) : null;
    const snapValue = positive(snapshot?.close);
    const snap = snapAt && snapValue !== null
        ? figures(snapAt, snapValue, snapValue - Number(snapshot!.change_price), positive(snapshot!.total_amount), null)
        : null;
    if (!liveAt || liveValue === null) return snap;
    if (snap && order(snap) > order(liveAt)) return snap;
    // 即時這筆沒帶成交金額：快照是同一時間的才拿來補
    const amount = positive(quote!.amount_sum) ?? (snap && order(snap) === order(liveAt) ? snap.amount : null);
    return figures(liveAt, liveValue, Number(quote!.reference), amount, positive(quote!.estimate_amount_sum));
}

/** 漲跌家數：quotes 是即時報價與存下的收盤報價，取時間最新、而且真的有家數的一筆 */
export function breadthView(quotes: readonly (SseIndexQuote | undefined)[]): BreadthView | null {
    let best: BreadthView | null = null;
    for (const q of quotes) {
        const at = q ? stamp(q.date, q.time) : null;
        if (!q || !at || (best && order(best) >= order(at))) continue;
        const b = breadthOf(q.raise_count, q.flat_count, q.fall_count);
        if (b.total > 0) best = { ...at, ...b, limitUp: q.limit_up_count ?? null, limitDown: q.limit_down_count ?? null };
    }
    return best;
}

/**
 * 成分股貢獻：時間用伺服器計算的時間（台北）。
 * 收盤後才查的，伺服器回的時間是當天 00:00:01、試撮（2026-12-24 實測；價格與點數已經是收盤的）。
 * queriedMs＝查詢送出的時間：市場狀態是已收盤、而且是那一天收盤後才查的，才當作收盤結果；早上查到留著的不算。
 */
export function contributionView(state: IcProjectionState | undefined, queriedMs?: number): ContributionView | null {
    const ns = parseCalculatedAtNs(state?.calculatedAt);
    const at = state && ns !== null ? stamp(state.date, taipeiClock(Number(ns / 1_000_000n))) : null;
    if (!state || !at) return null;
    const rows = (state.entries ?? []).filter(e => Number.isFinite(e.value) && e.value !== 0).slice(0, CONTRIBUTION_ROWS);
    // 開盤前換了日期、點數還全是 0：不算今天的資料
    if (rows.length === 0 && at.time < OPEN_TIME) return null;
    const ended = state.marketPhase === 'closed';
    if (ended && at.time < OPEN_TIME && queriedMs !== undefined && isSettled(at.day, queriedMs)) return { day: at.day, time: CLOSE_TIME, rows, simtrade: false, closed: true };
    // 收盤後伺服器也標試撮，不是真的試撮；時間還在開盤前的照標
    return { ...at, rows, simtrade: state.simtrade && !(ended && at.time >= CLOSE_TIME), closed: false };
}

/** 有資料的最新一天；都沒有時 null */
export function newestDay(parts: readonly (Stamp | null)[]): string | null {
    return parts.reduce<string | null>((max, p) => (p && (max === null || p.day > max) ? p.day : max), null);
}

/** 不是這一天的當作還沒有資料 */
export const onDay = <T extends Stamp>(part: T | null, day: string | null): T | null => (part && part.day === day ? part : null);

/** 台北的今天（YYYY-MM-DD）與現在時間（HH:MM:SS） */
export function taipeiNow(ms: number): Stamp {
    const iso = new Date(ms + 8 * 3_600_000).toISOString();
    return { day: iso.slice(0, 10), time: iso.slice(11, 19) };
}

const seconds = (t: string) => Number(t.slice(0, 2)) * 3600 + Number(t.slice(3, 5)) * 60 + Number(t.slice(6, 8));

/** 今天開盤中（09:01–13:30），這份資料卻超過 OVERVIEW_QUIET_MS 沒有更新 */
export function isQuiet(at: Stamp, nowMs: number): boolean {
    const now = taipeiNow(nowMs);
    if (at.day !== now.day || now.time < '09:01:00' || now.time > '13:30:00') return false;
    return (seconds(now.time) - seconds(at.time)) * 1000 > OVERVIEW_QUIET_MS;
}

/** 收盤：成分股的收盤結果是這個時間；指數與家數要到 INDEX_CLOSE_TIME（13:33）那筆 */
const CLOSE_TIME = '13:30:00';
/** 過了這個時間，當天就不再等新資料 */
const SETTLED_TIME = '13:35:00';

/** 這個交易日不會再有新資料：今天過了 13:35，或是以前的日子 */
export function isSettled(day: string, nowMs: number): boolean {
    const now = taipeiNow(nowMs);
    return day < now.day || (day === now.day && now.time >= SETTLED_TIME);
}

/** 已經收盤，這份資料卻還是收盤前的。13:35 以前最終的指數報價可能還沒到，先只看是不是 13:30 以後 */
export function isUnclosed(at: Stamp, source: 'quote' | 'stocks', nowMs: number): boolean {
    const now = taipeiNow(nowMs);
    const settled = isSettled(at.day, nowMs);
    if (!settled && (at.day !== now.day || now.time <= CLOSE_TIME)) return false;
    return at.time < (settled && source === 'quote' ? INDEX_CLOSE_TIME : CLOSE_TIME);
}

/** 同一天的資料，比旁邊的指數舊超過 OVERVIEW_QUIET_MS。成分股 13:30 就是收盤結果，不算舊 */
export const isBehind = (at: Stamp, source: 'quote' | 'stocks', figures: Stamp | null): boolean =>
    figures !== null && at.day === figures.day && !(source === 'stocks' && at.time >= CLOSE_TIME) && (seconds(figures.time) - seconds(at.time)) * 1000 > OVERVIEW_QUIET_MS;

/** 額度用完之後已經恢復過：每天台北 08:00 恢復（同 lib/quote-quota），剛好是 UTC 換日 */
export const quotaRenewed = (usedUpMs: number, nowMs: number): boolean => Math.floor(usedUpMs / 86_400_000) < Math.floor(nowMs / 86_400_000);

/** 2026-12-24 → 12/24 */
export const monthDay = (day: string): string => day.slice(5).replace('-', '/');

/** 對指數影響的點數：帶正負號；很小的多寫幾位，不寫成 0.00 */
export function fmtPoints(v: number): string {
    const abs = Math.abs(v);
    return `${v > 0 ? '+' : '−'}${abs.toFixed(abs < 0.001 ? 5 : abs < 0.1 ? 3 : 2)}`;
}
