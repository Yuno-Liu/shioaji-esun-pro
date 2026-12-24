// src/mobile/lib/watch-sparkline-data.ts — 自選列迷你走勢的資料（目前時段的 1 分 K 收盤價＋即時尾段）
//
// 時段（設計規格 §9.3）：用 lib/intraday-session.ts 的 sessionWindowFor()，不用日曆日。
// - 盤中或收盤後（下一段開始前）：目前這一段。期貨日盤、夜盤各自一段（時間依商品，lib/futures-hours：多數是
//   08:45–13:45、15:00–翌日 05:00），跨午夜不換段；股票 09:00–13:30。
// - 沒有夜盤的股票期貨、股票選擇權（lib/deriv-sessions tradesAtNight）：晚上也是當天日盤，不查夜盤。
// - 盤前、週末：最近一段（期貨 07:30 顯示前一晚夜盤，週六顯示週五夜盤；股票週六顯示週五）。
// - K 棒以 wallClockToUtc(datetime) 落在 (start, end + CLOSE_GRACE] 篩選；請求範圍是該時段的日期
//   （股票只有當日，期貨夜盤是起訖兩天）。
// - 最近一段沒有資料（假日），且這段已不在盤中：同一次排隊內往前補找一次（SPARK_FALLBACK_DAYS 天），
//   顯示找到的最近一段；仍沒有就保持空白，直到時段鍵改變，不每 15 分鐘重抓。
// - 夜盤過了開盤寬限還沒有 K 棒（冷門契約，或看不出沒有夜盤的商品）：畫當天日盤，那一段已經在同一次的回應裡，不多查。
//   列一直可見時不重查；重新可見、且過了 SPARK_RETRY_MS 才再查一次。
// - 畫的是前一段時，新時段的第一筆成交一到就清掉舊線、從這一筆重新畫，不讓舊線留在新的價格旁邊；K 棒過了間隔再讀。
//   App 在背景時錯過那一筆的，由快照的成交時間補上（recordSparkSnapshot）。
//
// 美股（region 'US'，自選美股列）：同一套規則，時段換成一般盤（SessionKind 'US'，紐約牆鐘 09:30–16:00，夏令／冬令由
// lib 的紐約牆鐘轉換處理），以下差別：
// - 請求範圍多含前一個平日：盤前、夜盤時列上的價格是昨收，報價推不出「所畫那一天」的前收，改取前一天最後一根的收盤
//   （SparkSeries.reference；列有自己的參考價時以列的為準）。
// - 當天過了開盤寬限仍沒有資料（休市日或還沒有成交）：盤中也往前補找，畫最近一個交易日；當天有成交後再讀當天的
//   （兩次讀取至少相隔 SPARK_RETRY_MS）。
// - 尾段只接一般盤成交（盤前、盤後、夜盤不接）。
//
// 昨收虛線與顏色（台股）：用「所畫那一段」的參考價（windowReference），不用列上最新報價的；不知道就不畫虛線。
//
// 每日查詢流量用完（#650）：查詢回空、沒有錯誤。沒有資料時先問流量（lib/quote-quota）；用完或查不到流量都當失敗，
// 不記成「沒有資料」、不蓋掉已有的走勢。用完時列可見就等流量恢復重查一次，不可見的列之後再可見時重查。
//
// 請求上限（使用者要求的迷你走勢，有限制地做；設計規格 §7.2、§13）：
// - 只有「畫面上看得到、且設定開啟」的列才 retain（自選頁沿用 IntersectionObserver 的可見列判斷）。
// - 模組層快取，鍵＝代碼＋時段起點：每檔每段成功讀取後不再請求（切換分頁、捲動來回都不重抓），
//   只有「盤中讀過、收盤後重新 retain」時補讀一次（每檔每段最多 2 次成功讀取），補上盤中沒看到的部分。
// - 盤中失敗或資料不足 2 根：SPARK_RETRY_MS 後才重試；列一直可見時由計時器到期重新排隊。
// - 失敗是券商連線造成的（lib/broker-recovery）：可見的列等伺服器回報恢復，各重查一次、彼此錯開（上游 chart-history-recovery），
//   不必等 SPARK_RETRY_MS；又失敗就等下一次斷線恢復或 SPARK_RETRY_MS。恢復時不可見的列，之後再可見時才查。
// - 佇列同時最多 SPARK_CONCURRENCY 個請求；列不可見或離開頁面（retain 全部釋放）時，尚未開始的請求移出佇列。
//   已送出的請求無法中止（fetchKbars 沒有 signal），結果照樣寫入快取。
// - 時段鍵由每分鐘一次的時鐘推得（只在有 active 列時計時）；鍵改變或時段收盤時列重新 retain。
//
// 即時尾段（不增加請求）：列收到的已節流成交（排除試撮）以 1 分 K label（分鐘結束）為桶寫入：
// 同一分鐘取代、新分鐘 append，只接受同一時段、晚於最後一根 K 棒的分鐘。走勢＝K 棒＋尾段，超過
// SPARK_MAX_POINTS 等距抽樣（保留最後一點）。尾段每筆都寫，但每檔最多每 SPARK_REDRAW_MS 重算並通知重畫一次：
// 第一筆立即、之後合併到間隔結束時補畫，最後一筆一定會畫到。列不可見或 App 在背景時沒有成交寫入尾段（見下方時間軸）。
//
// 時間軸（使用者要求「x 軸固定是開盤期間 9 點–13 點半」）：每個點另存它在「實際顯示的時段」內的位置 xs
// （0＝開盤、1＝收盤；label 是分鐘結束，收盤寬限內的 label 夾在 1），與抽樣後的點一一對應，和點同時重算、
// 放在同一個快照（SparkSeries），列只訂閱一次、點與位置不會錯開。股票、指數 09:00–13:30；期貨／選擇權日盤
// 08:45–13:45、夜盤 15:00–05:00。盤中線只畫到最後一點（約為現在）；列不可見期間沒寫入尾段的空檔畫成直線，
// 收盤後的補讀會補齊。

import { useEffect, useSyncExternalStore } from 'react';
import { nextChartHistoryRevision, usCandlesToKbars } from '../../lib/chart-history';
import { reloadAfterRecovery } from '../../lib/chart-history-recovery';
import { contractLinkKey } from '../../lib/contract-key';
import { OPEN_GRACE_S } from '../../lib/history-retry';
import { CLOSE_GRACE, hasNightSession, isUsChartTrade, nyWallClockNow, sessionKindOf, sessionWindowFor, type SessionKind, type SessionWindow } from '../../lib/intraday-session';
import { windowQuoteReference, windowValues } from '../../lib/limit-state';
import { checkQuoteQuota, EmptyAnswerError, onQuotaReset, QUOTA_RECHECK_MS } from '../../lib/quote-quota';
import { fetchKbars } from '../../lib/shioaji';
import type { ContractBase, ContractInfo } from '../../lib/types/contract';
import type { KBars, Snapshot } from '../../lib/types/market';
import { fetchUsKbars } from '../../lib/us/us-history';
import { nowWallClockUtc, wallClockToUtc } from '../../lib/utils/kbars';
import { BROKER_DOWN, failedByBroker } from './broker-recovery';
import { tradesAtNight } from './deriv-sessions';

/** 同時進行的 K 線請求上限 */
export const SPARK_CONCURRENCY = 2;
/** 盤中失敗或資料不足時，再次嘗試前的最短間隔（ms） */
export const SPARK_RETRY_MS = 15 * 60_000;
/** 每條走勢最多的點數（抽樣） */
export const SPARK_MAX_POINTS = 120;
/** 最近一段沒有資料（假日）時往前補找的天數（每段最多補找一次） */
export const SPARK_FALLBACK_DAYS = 5;
/** 即時成交造成的重算與重畫，每檔的最短間隔（ms） */
export const SPARK_REDRAW_MS = 1_000;
/** 時段鍵時鐘的間隔（ms） */
export const SPARK_CLOCK_MS = 60_000;

const H = 3600;
const DAY = 86400;

type Status = 'idle' | 'queued' | 'loading' | 'ok' | 'empty' | 'error';

interface Bar {
    /** 1 分 K label（分鐘結束，台灣牆鐘編碼的 UTC 秒） */
    t: number;
    c: number;
}

/** 走勢快照：收盤價與每點在顯示時段內的位置（0＝開盤、1＝收盤），一一對應 */
export interface SparkSeries {
    points: readonly number[];
    xs: readonly number[];
    /** 所畫的時段（可能不是現在這一段） */
    win: SessionWindow;
    /** 所畫那一天的前收（只有美股，由前一天的 K 棒取得） */
    reference?: number;
}

interface Entry {
    key: string;
    /** 連動鍵（台股裸代碼、美股 US:CODE） */
    code: string;
    kind: SessionKind;
    contract: ContractBase;
    /** 鍵代表的時段 */
    target: SessionWindow;
    /** 實際顯示的時段（假日補找時早於 target） */
    win: SessionWindow;
    status: Status;
    /** 排隊前的狀態（取消排隊或補讀失敗時還原） */
    before: Status;
    bars: Bar[];
    tail: Bar[];
    reference: number | undefined;
    /** 抽樣後的點與時間軸位置（不足 2 點時 null） */
    series: SparkSeries | null;
    retryAt: number;
    /** 查詢流量用完：可見時等恢復，不排計時重試 */
    quotaUsed: boolean;
    /** 最近一次讀取失敗（開始讀取時清掉）；brokerDown＝券商連線造成的 */
    failure: { brokerDown: boolean } | null;
    /** 給 reloadAfterRecovery：最近一次因恢復重查的編號 */
    revision: number;
    /** 最近一次成功讀取的牆鐘秒（0＝尚未） */
    fetchedAt: number;
    /** 成功讀取次數（≥2 根） */
    reads: number;
    holders: number;
    /** 取消已排定的重試（計時器或等流量恢復） */
    cancelRetry: (() => void) | null;
    /** 最近一次因即時成交重算的時間（ms） */
    drawnAt: number;
    /** 已排定的補畫 */
    redrawTimer: ReturnType<typeof setTimeout> | null;
}

const entries = new Map<string, Entry>();
const queue: string[] = [];
let inflight = 0;
/** 測試重設後，舊請求的完成不再影響計數 */
let generation = 0;
const listeners = new Set<() => void>();
const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | null = null;

const emit = () => listeners.forEach(l => l());

// ---------------------------------------------------------------------------
// 時段

/** 紐約牆鐘每秒只換算一次：列每次重繪都會取時段鍵，時區換算（Intl）較貴 */
let nyClock = { sec: -1, wall: 0 };

/** 這種時段的「現在」（牆鐘編碼；美股紐約、其他台北） */
function wallNow(kind: SessionKind): number {
    if (kind !== 'US') return nowWallClockUtc();
    const sec = Math.floor(Date.now() / 1000);
    if (nyClock.sec !== sec) nyClock = { sec, wall: nyWallClockNow(sec * 1000) };
    return nyClock.wall;
}

function isWeekendStart(win: SessionWindow): boolean {
    const wd = new Date(win.start * 1000).getUTCDay(); // 牆鐘編碼 → 台灣星期
    return wd === 0 || wd === 6;
}

function prevWindow(sec: SessionKind, win: SessionWindow): SessionWindow {
    // 期貨：各段開盤前 4 小時都落在前一段裡。夜盤 15:00、17:25 開 → 11:00、13:25（當天日盤）；
    // 日盤 08:00、08:45 開 → 04:00、04:45（前一晚夜盤）
    if (hasNightSession(sec)) return sessionWindowFor(sec, win.start - 4 * H);
    return sessionWindowFor(sec, win.start - DAY);
}

/** 這一段沒有開：週末開始的，或這個商品沒有的夜盤 */
const notHeld = (win: SessionWindow, night: boolean) => isWeekendStart(win) || (win.night && !night);

/** 前一段有開的時段 */
function prevHeldWindow(sec: SessionKind, from: SessionWindow, night: boolean): SessionWindow {
    let win = from;
    for (let i = 0; i < 8; i++) {
        win = prevWindow(sec, win);
        if (!notHeld(win, night)) break;
    }
    return win;
}

/** 1 分 K label 所屬時段：收盤寬限內的 label（期貨 13:46–13:49、夜盤 05:01–05:04）歸剛收的那段 */
function labelWindow(sec: SessionKind, t: number): SessionWindow {
    const w = sessionWindowFor(sec, t);
    return t > w.start ? w : sessionWindowFor(sec, t - CLOSE_GRACE);
}

const inWindow = (win: SessionWindow, t: number) => t > win.start && t <= win.end + CLOSE_GRACE;

/**
 * 走勢要畫的時段：目前這段已開始（盤中或已收、下一段未開始）就是它（current）；
 * 盤前、週末則退到最近一段已開始的時段。國定假日無從得知，由讀取時補找處理。
 * night：這個商品有夜盤（tradesAtNight）；沒有時只在日盤之間選。
 */
export function sparkTarget(sec: SessionKind, now: number, night = true): { win: SessionWindow; current: boolean } {
    const win = sessionWindowFor(sec, now);
    if (now > win.start && !notHeld(win, night)) return { win, current: true };
    return { win: prevHeldWindow(sec, win, night), current: false };
}

export function sparkKey(code: string, sessionStart: number): string {
    return `${code}|${sessionStart}`;
}

/** 目前的快取鍵（代碼＋時段起點） */
export function currentSparkKey(code: string, sec: SessionKind, now: number = wallNow(sec), night = true): string {
    return sparkKey(code, sparkTarget(sec, now, night).win.start);
}

/** 目標時段是否已收盤（含寬限）；收盤時列重新 retain，讓盤中讀過的補讀一次 */
export function sparkSessionClosed(sec: SessionKind, now: number = wallNow(sec), night = true): boolean {
    return now > sparkTarget(sec, now, night).win.end + CLOSE_GRACE;
}

type WindowQuote = Parameters<typeof windowQuoteReference>[2];

/**
 * 所畫時段的參考價（虛線與顏色）。列上最新的報價可能已經是下一段的（試撮 tick 的漲跌、早上換過的合約），
 * 所以只用時間落在這一段的報價，或日期相符的合約參考價；都沒有就是不知道（undefined）。
 * 夜盤只看報價：合約可能還是日盤時載入的，日期卻一樣。
 */
export function windowReference(contract: ContractBase & Partial<ContractInfo>, win: SessionWindow, quote: WindowQuote, now = Date.now()): number | undefined {
    return (win.night ? windowQuoteReference(contract, win, quote) : windowValues(contract, win, quote, now).reference) ?? undefined;
}

const wallDate = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// K 棒

/** 落在時段 (start, end + CLOSE_GRACE] 的收盤價（datetime 為台灣牆鐘），略過無效值 */
export function sessionBars(k: KBars, win: SessionWindow): Bar[] {
    const out: Bar[] = [];
    for (let i = 0; i < k.datetime.length; i++) {
        const dt = k.datetime[i];
        if (!dt) continue;
        const t = wallClockToUtc(dt);
        if (!inWindow(win, t)) continue;
        const c = Number(k.Close[i]);
        if (Number.isFinite(c) && c > 0) out.push({ t, c });
    }
    return out;
}

/** 不晚於 before 的最近一段有資料的時段 */
function latestSessionBars(k: KBars, sec: SessionKind, before: number): { win: SessionWindow; bars: Bar[] } | null {
    for (let i = k.datetime.length - 1; i >= 0; i--) {
        const dt = k.datetime[i];
        const c = Number(k.Close[i]);
        if (!dt || !(c > 0)) continue;
        const t = wallClockToUtc(dt);
        if (!(t <= before)) continue;
        const win = labelWindow(sec, t);
        const bars = sessionBars(k, win);
        if (bars.length > 0) return { win, bars };
    }
    return null;
}

/** 早於 start 的最後一根收盤（所畫那一天的前收） */
function closeBefore(k: KBars, start: number): number | undefined {
    for (let i = k.datetime.length - 1; i >= 0; i--) {
        const dt = k.datetime[i];
        const c = Number(k.Close[i]);
        if (dt && c > 0 && wallClockToUtc(dt) <= start) return c;
    }
    return undefined;
}

/** 抽樣的索引：不超過 SPARK_MAX_POINTS 時全取；否則等距抽樣並保留最後一點 */
function sampleIndices(n: number): number[] {
    if (n <= SPARK_MAX_POINTS) return Array.from({ length: n }, (_, i) => i);
    const step = n / (SPARK_MAX_POINTS - 1);
    const out: number[] = [];
    for (let i = 0; i < SPARK_MAX_POINTS - 1; i++) out.push(Math.floor(i * step));
    out.push(n - 1);
    return out;
}

/** 超過上限時等距抽樣並保留最後一點 */
export function samplePoints(closes: readonly number[]): number[] {
    return sampleIndices(closes.length).map(i => closes[i]!);
}

function recompute(e: Entry): void {
    const all = e.tail.length > 0 ? [...e.bars, ...e.tail] : e.bars;
    if (all.length < 2) {
        e.series = null;
        return;
    }
    const idx = sampleIndices(all.length);
    // 時間軸位置：K 棒與尾段的 t 是分鐘結束的 label；盤中只到最後一點，收盤寬限內的 label 夾在 1
    const span = e.win.end - e.win.start;
    e.series = {
        points: idx.map(i => all[i]!.c),
        xs: idx.map(i => Math.min(1, Math.max(0, (all[i]!.t - e.win.start) / span))),
        win: e.win,
        reference: e.reference,
    };
}

// ---------------------------------------------------------------------------
// 佇列

interface LoadResult {
    win: SessionWindow;
    bars: Bar[];
    reference?: number;
    wall: number;
    inProgress: boolean;
}

function readBars(e: Entry, start: number, end: number): Promise<KBars> {
    if (e.kind === 'US') return fetchUsKbars(e.contract, wallDate(start), wallDate(end)).then(usCandlesToKbars);
    return fetchKbars(e.contract, wallDate(start), wallDate(end));
}

/** 沒有查到資料：流量還有才算真的沒有，否則丟 EmptyAnswerError（走失敗分支，不記成沒有資料） */
async function assertQuotaLeft(): Promise<void> {
    const quota = await checkQuoteQuota();
    if (quota !== 'left') throw new EmptyAnswerError(quota);
}

async function load(e: Entry): Promise<LoadResult> {
    const { target, kind } = e;
    const us = kind === 'US';
    const k = await readBars(e, us ? prevHeldWindow(kind, target, true).start : target.start, target.end);
    const wall = wallNow(kind);
    const inProgress = wall > target.start && wall <= target.end + CLOSE_GRACE;
    const bars = sessionBars(k, target);
    if (bars.length > 0) return { win: target, bars, reference: us ? closeBefore(k, target.start) : undefined, wall, inProgress };
    const early = inProgress && wall <= target.start + OPEN_GRACE_S;
    // 夜盤過了開盤寬限（或收盤後）還沒有 K 棒：查詢範圍從夜盤開始那天的 00:00 起，當天日盤已經在回應裡
    const day = target.night && !early ? latestSessionBars(k, kind, target.start) : null;
    if (day && !day.win.night) return { ...day, wall, inProgress };
    await assertQuotaLeft();
    // 美股過了開盤寬限還沒有資料：休市日或還沒有成交，盤中也補找
    if (inProgress && (early || !us)) return { win: target, bars, wall, inProgress };
    // 假日：這段沒有資料、也不在盤中 → 往前補找一次，顯示最近一段
    const older = await readBars(e, target.start - SPARK_FALLBACK_DAYS * DAY, target.end);
    const found = latestSessionBars(older, kind, target.start);
    if (found) return { ...found, reference: us ? closeBefore(older, found.win.start) : undefined, wall, inProgress };
    await assertQuotaLeft();
    return { win: target, bars, wall, inProgress };
}

function apply(e: Entry, r: LoadResult): void {
    e.quotaUsed = false;
    // 之後再斷線時重新算，不接著上一次恢復
    if (e.revision > 0) e.revision = nextChartHistoryRevision();
    // 盤中還沒有這一段的 K 棒（休市日或還沒有成交），拿到的是前一段：有成交後、過了間隔才再讀
    const waiting = r.inProgress && r.win.start !== e.target.start;
    if (r.win.start !== e.target.start && e.tail.length > 0) {
        // 這一段已經有即時成交，只是沒有查到 K 棒（還沒發布）：不換回前一段的線
        e.status = 'empty';
        e.retryAt = r.inProgress ? Date.now() + SPARK_RETRY_MS : Number.POSITIVE_INFINITY;
        return;
    }
    if ((r.bars.length < 2 || waiting) && e.before === 'ok') {
        // 收盤後補讀反而沒拿到：保留原本的 K 棒與尾段，不再補讀（盤中還沒有當天的 K 棒：過了間隔再讀）
        e.status = 'ok';
        if (r.inProgress) e.retryAt = Date.now() + SPARK_RETRY_MS;
        else e.reads = 2;
        return;
    }
    e.win = r.win;
    e.bars = r.bars;
    e.reference = r.reference;
    const lastT = r.bars.length > 0 ? r.bars[r.bars.length - 1]!.t : -Infinity;
    e.tail = r.win.start === e.target.start ? e.tail.filter(b => b.t > lastT) : [];
    recompute(e);
    if (r.bars.length >= 2) {
        e.status = 'ok';
        e.reads++;
        e.fetchedAt = r.wall;
        e.retryAt = waiting ? Date.now() + SPARK_RETRY_MS : 0;
    } else {
        e.status = 'empty';
        // 盤中可能只是還沒成交：稍後再試；已不在盤中（收盤、假日）：保持空白到時段鍵改變
        e.retryAt = r.inProgress ? Date.now() + SPARK_RETRY_MS : Number.POSITIVE_INFINITY;
    }
}

function fail(e: Entry, error: unknown): void {
    e.status = e.before === 'ok' ? 'ok' : 'error';
    e.quotaUsed = error instanceof EmptyAnswerError && error.quota === 'used';
    e.retryAt = Date.now() + (e.quotaUsed ? QUOTA_RECHECK_MS : SPARK_RETRY_MS);
    const failure = { brokerDown: false };
    e.failure = failure;
    void failedByBroker(error).then(down => {
        if (!down || e.failure !== failure || entries.get(e.key) !== e) return;
        failure.brokerDown = true;
        scheduleRetry(e);
    });
}

function needsCloseRefresh(e: Entry, wall: number): boolean {
    return e.reads === 1 && e.fetchedAt > 0
        && e.fetchedAt <= e.target.end && wall > e.target.end + CLOSE_GRACE;
}

/** 台股夜盤中畫的還是日盤：列不可見時可能已經有成交，重新可見時再查（美股等即時成交，不查） */
function missedNight(e: Entry, wall: number): boolean {
    return e.kind !== 'US' && e.win.start !== e.target.start && wall <= e.target.end + CLOSE_GRACE;
}

function isDue(e: Entry, nowMs: number, wall: number): boolean {
    if (e.status === 'idle') return true;
    if (e.status === 'error' || e.status === 'empty') return nowMs >= e.retryAt;
    if (e.status === 'ok') return (needsCloseRefresh(e, wall) || missedNight(e, wall)) && nowMs >= e.retryAt;
    return false;
}

function clearRetry(e: Entry): void {
    e.cancelRetry?.();
    e.cancelRetry = null;
}

function clearRedraw(e: Entry): void {
    if (e.redrawTimer !== null) clearTimeout(e.redrawTimer);
    e.redrawTimer = null;
}

/** 重算並通知；間隔內的合併成一次，在間隔結束時補畫 */
function redraw(e: Entry): void {
    if (e.redrawTimer !== null) return;
    const draw = () => {
        e.redrawTimer = null;
        e.drawnAt = Date.now();
        recompute(e);
        emit();
    };
    const wait = e.drawnAt + SPARK_REDRAW_MS - Date.now();
    // 時鐘往回調時 wait 會大於間隔：最多等一個間隔
    if (wait <= 0) draw();
    else e.redrawTimer = setTimeout(draw, Math.min(wait, SPARK_REDRAW_MS));
}

function enqueue(e: Entry): void {
    clearRetry(e);
    e.before = e.status;
    e.status = 'queued';
    queue.push(e.key);
    pump();
}

/** 列仍可見時，重試時間到（流量用完時是流量恢復；券商斷線時恢復就算）就重新排隊（不必等列重新可見） */
function scheduleRetry(e: Entry): void {
    clearRetry(e);
    if (e.holders <= 0 || !Number.isFinite(e.retryAt)) return;
    const wall = wallNow(e.kind);
    const waiting = e.status === 'error' || e.status === 'empty' || (e.status === 'ok' && needsCloseRefresh(e, wall));
    if (!waiting || typeof setTimeout !== 'function') return;
    if (e.quotaUsed) {
        e.cancelRetry = onQuotaReset(() => {
            e.cancelRetry = null;
            if (e.holders > 0 && entries.get(e.key) === e) enqueue(e);
        });
        return;
    }
    // 時間到重新排隊時，enqueue 會連同等待恢復的一起取消；這裡不清 cancelRetry，否則那一個就取消不掉
    const timer = setTimeout(() => {
        if (e.holders > 0 && entries.get(e.key) === e && isDue(e, Date.now(), wallNow(e.kind))) enqueue(e);
    }, Math.max(0, e.retryAt - Date.now()));
    const query = { contract: e.contract, start: wallDate(e.target.start), end: wallDate(e.target.end), revision: e.revision };
    const stopWaiting = e.failure?.brokerDown
        ? reloadAfterRecovery(BROKER_DOWN, query, revision => {
            e.revision = revision;
            if (e.holders > 0 && entries.get(e.key) === e && e.failure) enqueue(e);
        })
        : () => undefined;
    e.cancelRetry = () => {
        clearTimeout(timer);
        stopWaiting();
    };
}

function pump(): void {
    while (inflight < SPARK_CONCURRENCY && queue.length > 0) {
        const key = queue.shift()!;
        const e = entries.get(key);
        if (!e || e.status !== 'queued') continue;
        e.status = 'loading';
        e.failure = null;
        inflight++;
        const gen = generation;
        // Promise.resolve 包起來：同步拋錯或回傳非 Promise 都走失敗分支，不會讓排隊卡住
        Promise.resolve()
            .then(() => load(e))
            .then(r => apply(e, r), (error: unknown) => fail(e, error))
            .finally(() => {
                if (gen !== generation) return;
                inflight--;
                emit();
                scheduleRetry(e);
                pump();
            });
    }
}

/** 畫的是前一段，這一段開始有成交了：清掉舊線，從即時成交重新畫 */
function startOver(e: Entry): void {
    e.win = e.target;
    e.bars = [];
    e.tail = [];
    e.reference = undefined;
    e.series = null;
    e.before = 'empty';
    if (e.status === 'ok') e.status = 'empty';
    // 前一段的讀取不算這一段的，收盤後才會補讀（美股的讀取次數維持原本的上限）
    if (e.kind !== 'US') e.reads = 0;
}

/** 同一代碼換時段後，移除舊時段、沒有持有者也沒有進行中請求的項目（快取不跨段累積） */
function pruneCode(code: string, keep: string): void {
    for (const [key, e] of entries) {
        if (key !== keep && e.code === code && e.status !== 'loading' && e.holders <= 0) {
            clearRetry(e);
            clearRedraw(e);
            entries.delete(key);
        }
    }
}

/**
 * 列可見時呼叫：需要時排入佇列。回傳釋放函式；最後一個持有者釋放時，尚未開始的請求移出佇列。
 */
export function retainSparkline(contract: ContractBase): () => void {
    const code = contractLinkKey(contract);
    const kind = sessionKindOf(contract);
    const wall = wallNow(kind);
    const { win } = sparkTarget(kind, wall, tradesAtNight(contract));
    const key = sparkKey(code, win.start);
    let e = entries.get(key);
    if (!e) {
        pruneCode(code, key);
        e = {
            key, code, kind, contract, target: win, win, status: 'idle', before: 'idle', bars: [], tail: [], reference: undefined, series: null,
            retryAt: 0, quotaUsed: false, failure: null, revision: 0, fetchedAt: 0, reads: 0, holders: 0, cancelRetry: null, drawnAt: 0, redrawTimer: null,
        };
        entries.set(key, e);
    }
    const entry = e;
    entry.holders++;
    if (isDue(entry, Date.now(), wall)) enqueue(entry);
    else if (entry.holders === 1 && entry.status !== 'queued' && entry.status !== 'loading') scheduleRetry(entry);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        entry.holders--;
        if (entry.holders > 0) return;
        clearRetry(entry);
        if (entry.status === 'queued') {
            const i = queue.indexOf(key);
            if (i >= 0) queue.splice(i, 1);
            entry.status = entry.before;
            // 恢復後排到了卻沒有送出：下次可見時照樣可以查
            if (entry.failure) entry.revision = nextChartHistoryRevision();
        }
    };
}

/**
 * 即時成交寫入尾段（code＝連動鍵；t＝成交時間，商品所在市場的牆鐘編碼）。只寫入已有的項目（列 retain 過）、
 * 同一時段、晚於最後一根 K 棒的分鐘；與最後一根同一分鐘時更新它的收盤。
 */
export function recordSparkTick(code: string, sec: SessionKind, price: number, t: number): void {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(t)) return;
    const label = Math.floor(t / 60) * 60 + 60;
    const w = labelWindow(sec, label);
    if (!inWindow(w, label)) return;
    const e = entries.get(sparkKey(code, w.start));
    if (!e) return;
    const fresh = e.win.start !== w.start;
    if (fresh) startOver(e);
    const lastBar = e.bars[e.bars.length - 1];
    if (lastBar && label <= lastBar.t) {
        if (label < lastBar.t || lastBar.c === price) return;
        lastBar.c = price;
    } else {
        const last = e.tail[e.tail.length - 1];
        if (last && label < last.t) return;
        if (last && label === last.t) {
            if (last.c === price) return;
            last.c = price;
        } else {
            e.tail.push({ t: label, c: price });
        }
    }
    redraw(e);
    // K 棒：過了間隔就再讀，還沒到就排定
    if (!fresh || e.holders <= 0 || e.status !== 'empty') return;
    if (Date.now() >= e.retryAt) enqueue(e);
    else scheduleRetry(e);
}

/**
 * 畫的還是前一段，快照的最後成交卻已經是這一段的（那一筆在 App 背景或列不可見時發生）：當成這一段的第一筆成交。
 * 沒有成交過的合約，伺服器回量 0 和還沒到的時間，不算
 */
export function recordSparkSnapshot(code: string, sec: SessionKind, s: Partial<Pick<Snapshot, 'close' | 'datetime' | 'total_volume'>>): void {
    const t = s.datetime ? wallClockToUtc(s.datetime) : NaN;
    if (sec === 'US' || !(t <= wallNow(sec)) || s.total_volume === 0) return;
    const { win } = sparkTarget(sec, t);
    const e = entries.get(sparkKey(code, win.start));
    if (e && e.win.start !== win.start) recordSparkTick(code, sec, Number(s.close), t);
}

/** 目前時段快取的點（沒有資料時 null） */
export function getSparklinePoints(code: string, sec: SessionKind = 'STK'): readonly number[] | null {
    return entries.get(currentSparkKey(code, sec))?.series?.points ?? null;
}

/** 目前時段每個點在顯示時段內的位置（0–1，與 getSparklinePoints 一一對應；沒有資料時 null） */
export function getSparklineXs(code: string, sec: SessionKind = 'STK'): readonly number[] | null {
    return entries.get(currentSparkKey(code, sec))?.series?.xs ?? null;
}

export function subscribeSparklines(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/** 每 SPARK_CLOCK_MS 通知一次（只在有訂閱者時計時），讓列的時段鍵跟著時間前進 */
export function subscribeSparkClock(listener: () => void): () => void {
    clockListeners.add(listener);
    if (clockTimer === null && typeof setInterval === 'function') {
        clockTimer = setInterval(() => clockListeners.forEach(l => l()), SPARK_CLOCK_MS);
    }
    return () => {
        clockListeners.delete(listener);
        if (clockListeners.size === 0 && clockTimer !== null) {
            clearInterval(clockTimer);
            clockTimer = null;
        }
    };
}

const noopSubscribe = () => () => {};

/**
 * 列用：active（列可見、設定開啟、可畫走勢的商品）時 retain，回傳目前時段快取的走勢快照（點＋時間軸位置）。
 * 時段鍵改變（換段）或時段收盤時重新 retain。active 為 false 時不排隊、不請求、不計時，只讀快取。
 */
export function useSparkline(contract: ContractBase, active: boolean): SparkSeries | null {
    const code = contractLinkKey(contract);
    const sec = sessionKindOf(contract);
    const night = tradesAtNight(contract);
    const clock = active ? subscribeSparkClock : noopSubscribe;
    const key = useSyncExternalStore(clock, () => currentSparkKey(code, sec, undefined, night), () => '');
    const closed = useSyncExternalStore(clock, () => sparkSessionClosed(sec, undefined, night), () => false);
    useEffect(() => {
        if (!active) return;
        return retainSparkline(contract);
        // 合約物件可能因清單重讀換新；以代碼為準
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [code, active, key, closed]);
    return useSyncExternalStore(subscribeSparklines, () => entries.get(key)?.series ?? null, () => null);
}

/** 列用：把已節流的即時成交寫入尾段（試撮不算；沒有成交時間時用現在） */
export function useSparkTick(
    contract: ContractBase,
    tick: { close?: string | number | null; date?: string; time?: string; simtrade?: boolean; us?: { session: string; regular: string } } | undefined,
): void {
    const code = contractLinkKey(contract);
    const sec = sessionKindOf(contract);
    useEffect(() => {
        if (!tick || tick.simtrade === true) return;
        const parsed = tick.date && tick.time ? wallClockToUtc(`${tick.date}T${tick.time}`) : NaN;
        const t = Number.isFinite(parsed) && parsed > 0 ? parsed : wallNow(sec);
        // 美股 tick 含盤前、盤後、夜盤的成交：只接一般盤，價格取一般盤最新價（零股不算）；指數報價沒有盤別，由時段判斷
        if (tick.us && !isUsChartTrade(tick.us.session, t)) return;
        recordSparkTick(code, sec, Number(tick.us?.regular || tick.close), t);
    }, [tick, code, sec]);
}

/** 列用：快照換新、或走勢換段時檢查一次 */
export function useSparkSnapshot(contract: ContractBase, snapshot: Parameters<typeof recordSparkSnapshot>[2] | undefined, drawnStart: number | undefined): void {
    const code = contractLinkKey(contract);
    const sec = sessionKindOf(contract);
    useEffect(() => {
        if (snapshot && drawnStart !== undefined) recordSparkSnapshot(code, sec, snapshot);
    }, [snapshot, drawnStart, code, sec]);
}

/** 測試用：目前排隊與進行中的數量 */
export function sparklineQueueForTest(): { queued: number; inflight: number } {
    return { queued: queue.length, inflight };
}

/** 測試用：清空快取、佇列、計時與監聽 */
export function resetSparklinesForTest(): void {
    generation++;
    for (const e of entries.values()) {
        clearRetry(e);
        clearRedraw(e);
    }
    entries.clear();
    queue.length = 0;
    inflight = 0;
    listeners.clear();
    clockListeners.clear();
    if (clockTimer !== null) clearInterval(clockTimer);
    clockTimer = null;
}
