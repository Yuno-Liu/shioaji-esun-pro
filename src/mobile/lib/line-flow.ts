// src/mobile/lib/line-flow.ts — 走勢副圖「分時買賣力」「大單／小單買賣力」與「分價」的逐筆彙總（設計規格 §7.3）
//
// 副圖（retainLineFlow）與分價量表（retainVolumeProfile）共用同一次下載、同一次接合、同一份快取：先開哪一個都只送一次請求。
//
// 範圍：股票＋ETF（security_type STK；權證、指數、期貨、選擇權不提供：lineFlowSupported）。
//
// 資料：
// - 開啟指標時才以 fetchHistoryTicks(contract, 日期) 下載該日全部逐筆（POST /api/v1/data/ticks，欄位式陣列），
//   O(n) 一次彙總成每分鐘的桶；之後由即時成交（onAnyTick，沿用頁面既有的報價訂閱，不另訂閱）累加。不輪詢。
// - 量的單位是「張」（股票、ETF 的 tick volume 與 kbar 相同為張）；單筆成交金額＝價格 × 張 × 1000（元）。
// - tick_type：1＝外盤（主動買）、2＝內盤（主動賣）；0 或其他＝無法判斷，不計入買賣力。
//   零股（intraday_odd）、試撮（simtrade）、量 ≤ 0 的成交不計（onAnyTick 本來就不送，這裡再擋一次）。
//   開盤前（≤ 09:00）的成交不計。集合競價的撮合沒有主動買賣方，tick_type 只是標記：當日第一筆且在 09:00:30 前
//   （開盤集合競價）與 13:25 起（收盤集合競價、盤後定價）都不計。真實資料（2330，2026-11-06）開盤那筆 9,656 張、
//   收盤那筆 5,833 張，約占全天 16%，計入會讓累積線一開盤就大幅偏移。成交量副圖不受影響（量照常計）。
// - 分鐘：與走勢 K 棒相同的 label（tickBucket：時間無條件進位到分，夾在 (09:00, 13:30]）。
// - 大單：單筆成交金額 ≥ 門檻（LINE_FLOW_THRESHOLDS 每個門檻各記一份，改門檻不必重抓）；其餘為小單。
//   這是依單筆金額的估算，不是實際的投資人身分。
//
// 分價（VolumeProfile）：每個價位的總量、外盤量、內盤量。總量包含開盤與收盤集合競價、盤後定價，加起來等於當日總量；
// 這些成交的 tick_type 只是標記，所以只算進總量，不算外盤或內盤（算不算內外盤與副圖用同一個判斷：addFlowTick）。
//
// 歷史與即時的接合（不重複、不漏）：
// - 第一次 retain 時就開始收即時成交；請求進行中先緩衝。歷史回來後，緩衝裡只接「晚於最後一筆歷史」的成交：
//   時間（到微秒）早於最後一筆歷史的略過；與最後一筆歷史同一時間的，略過與歷史同時間筆數相同的筆數，其餘接上。
// - 之後以累計量（total_volume）檢查即時成交是否連續：本筆前的累計量 > 上一筆的累計量＝中間漏了（例如離開這檔、
//   訂閱被釋放）→ 標記過期；有人在看且距上次下載 ≥ FLOW_GAP_REFETCH_MIN_MS 才重抓一次（否則下次 retain 時）。
// - 下一筆成交還沒來之前（例如收盤後才回來），累計量看不出漏了。分價另外記成交訂閱的段落（lib/book-continuity 的
//   tradeFeedEpoch）：下載開始之後訂閱中斷過，就不能說資料完整（complete、liveSure），並標記過期、照同一個間隔重抓。
//   下載開始時當日最後的成交（盤後定價）已經結束，之後不會再有成交，不受中斷影響，也不再重抓。副圖的重抓時機不變。
//
// 快取與請求：
// - 以「代碼＋日期」為鍵存在記憶體（最多 MAX_FLOW_ENTRIES 份，先清沒人在看、最久沒用的）；
//   換檔、換週期再回到走勢沿用。正常情況每檔每日 1 次請求；只有偵測到漏量才再抓。
// - 失敗不自動重試：下次 retain（重新開關指標、重新進入走勢）且距失敗 ≥ FLOW_RETRY_MIN_MS 才重抓。
// - 分價面板另有［重新讀取］：距上次下載 ≥ FLOW_RETRY_MIN_MS 就重抓。
// - 每日查詢流量用完（#650，回空、沒有錯誤）：當成失敗並附說明（quota），有人在看時流量恢復後重抓一次。

import { subscribeFeeds, tradeFeedEpoch } from '../../lib/book-continuity';
import { isWarrantContract } from '../../lib/contract-market';
import { confirmEmpty, isQuotaUsedText, noTimes, onQuotaReset, quotaMessage } from '../../lib/quote-quota';
import { fetchHistoryTicks } from '../../lib/shioaji';
import { onAnyTick } from '../../lib/stream';
import type { ContractBase } from '../../lib/types/contract';
import type { SseTick } from '../../lib/types/market';
import type { HistoryTicks } from '../../lib/types/tick';
import { LINE_FLOW_THRESHOLDS } from './line-indicators';

export const MAX_FLOW_ENTRIES = 8;
/** 失敗後重新 retain 時，距上次失敗至少這麼久才重抓（避免連續開關狂打） */
export const FLOW_RETRY_MIN_MS = 30_000;
/** 偵測到漏量後重抓的最短間隔 */
export const FLOW_GAP_REFETCH_MIN_MS = 120_000;
/** 請求進行中緩衝的即時成交上限（超過就不再緩衝，標記過期，下次重抓） */
const MAX_BUFFER = 200_000;

const DAY = 86400;
const H = 3600;
/** 盤中連續交易結束（13:25 起為收盤集合競價）：這之後的成交不計入買賣力 */
export const CONTINUOUS_END_SOD = 13 * H + 25 * 60;
/** 當日第一筆成交若在 09:00 之後這幾秒內，視為開盤集合競價的撮合，不計入買賣力 */
export const OPEN_AUCTION_WINDOW_S = 30;
/** 當日最後的成交（14:30 盤後定價）都進來的時間：這之後才開始的下載不會再漏 */
export const DAY_DONE_SOD = 14 * H + 35 * 60;
/** 台灣時間比 UTC 早幾秒 */
const TW_OFFSET_S = 8 * H;

/**
 * 台股股票＋ETF 才提供（權證、指數、期貨、選擇權、美股不提供）。
 * 權證以 lib isWarrantContract 判斷：SDK 1.7 以前權證可能標成 STK，此時看代號編碼區間（上游 #394）。
 */
export function lineFlowSupported(contract: { security_type?: string | null; code?: string; region?: string | null } | null | undefined): boolean {
    // 美股（region 'US'）不提供：逐筆來源（fetchHistoryTicks）只查台股
    if (!contract || contract.security_type !== 'STK' || contract.region === 'US') return false;
    return !isWarrantContract({ security_type: contract.security_type, code: contract.code });
}

// ---- 純函式：解析、分桶、彙總 ----

/** 字串中的 HH:MM:SS(.ffffff) → 當日秒數（含小數）；找不到回傳 NaN */
export function tickSecondsOfDay(s: string): number {
    const m = /(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?/.exec(s); // 日期部分沒有冒號，不會誤配
    if (!m) return NaN;
    const frac = m[4] ? Number(`0.${m[4]}`) : 0;
    return Number(m[1]) * H + Number(m[2]) * 60 + Number(m[3]) + frac;
}

/** 'YYYY-MM-DD'、'YYYY/MM/DD'、'YYYYMMDD'（可帶時間）→ 8 位數字日期；認不得回傳 '' */
export function dateDigits(s: string): string {
    const m = /^(\d{4})\D?(\d{2})\D?(\d{2})/.exec(s);
    return m ? `${m[1]}${m[2]}${m[3]}` : '';
}

/** 8 位數字日期 → 當日 00:00 的牆鐘秒數（當 UTC，與圖表時間軸相同） */
export function dayStartUtc(digits: string): number {
    return Date.UTC(Number(digits.slice(0, 4)), Number(digits.slice(4, 6)) - 1, Number(digits.slice(6, 8))) / 1000;
}

export interface FlowMinute {
    /** 分鐘 label（牆鐘秒數，當 UTC） */
    time: number;
    /** 外盤量（張） */
    buy: number;
    /** 內盤量（張） */
    sell: number;
    /** 各門檻（LINE_FLOW_THRESHOLDS 同索引）的大單外盤量、內盤量（張） */
    bigBuy: number[];
    bigSell: number[];
}

export interface FlowAgg {
    minutes: Map<number, FlowMinute>;
    /** 計入的成交筆數（外盤＋內盤） */
    ticks: number;
    /** 已看過當日盤中第一筆成交（開盤集合競價的判斷只做一次） */
    openingSeen: boolean;
}

export function newFlowAgg(): FlowAgg {
    return { minutes: new Map(), ticks: 0, openingSeen: false };
}

/** 一筆成交計入彙總；回傳是否計入。dayUtc＝當日 00:00，sod＝當日秒數（含小數） */
export function addFlowTick(agg: FlowAgg, dayUtc: number, sod: number, price: number, volume: number, tickType: number): boolean {
    if (!(volume > 0) || !(price > 0) || !Number.isFinite(sod)) return false;
    const start = dayUtc + 9 * H;
    const end = dayUtc + 13.5 * H;
    const t = dayUtc + sod;
    // 盤前、收盤集合競價（13:25 起）與盤後定價不計
    if (t <= start || sod >= CONTINUOUS_END_SOD) return false;
    // 當日盤中第一筆（不論 tick_type）：在 09:00:30 前＝開盤集合競價的撮合，不計；之後才開始的第一筆是連續交易，照常計
    if (!agg.openingSeen) {
        agg.openingSeen = true;
        if (sod < 9 * H + OPEN_AUCTION_WINDOW_S) return false;
    }
    if (tickType !== 1 && tickType !== 2) return false;
    const label = Math.min(Math.max(Math.ceil(t / 60) * 60, start + 60), end);
    let m = agg.minutes.get(label);
    if (!m) {
        const n = LINE_FLOW_THRESHOLDS.length;
        m = { time: label, buy: 0, sell: 0, bigBuy: new Array<number>(n).fill(0), bigSell: new Array<number>(n).fill(0) };
        agg.minutes.set(label, m);
    }
    const amount = price * volume * 1000;
    const buy = tickType === 1;
    if (buy) m.buy += volume;
    else m.sell += volume;
    const big = buy ? m.bigBuy : m.bigSell;
    for (let k = 0; k < LINE_FLOW_THRESHOLDS.length; k++) {
        if (amount >= LINE_FLOW_THRESHOLDS[k]! * 10_000) big[k]! += volume;
    }
    agg.ticks += 1;
    return true;
}

// ---- 分價 ----

export interface PriceVolume {
    price: number;
    /** 總量（張），含集合競價與盤後定價 */
    total: number;
    outer: number;
    inner: number;
}

export interface VolumeProfile {
    prices: Map<number, PriceVolume>;
    total: number;
    outer: number;
    inner: number;
    /** Σ 價格 × 量（均價用） */
    amount: number;
    /** 最後一筆成交的時間（當日秒數）與價格；還沒有成交時 -Infinity、null */
    lastSod: number;
    lastPrice: number | null;
}

export function newVolumeProfile(): VolumeProfile {
    return { prices: new Map(), total: 0, outer: 0, inner: 0, amount: 0, lastSod: -Infinity, lastPrice: null };
}

/** 一筆成交計入分價；side：1 外盤、2 內盤、0 只算總量。回傳是否計入 */
export function addProfileTick(p: VolumeProfile, sod: number, price: number, volume: number, side: number): boolean {
    if (!(volume > 0) || !(price > 0) || !Number.isFinite(sod)) return false;
    let row = p.prices.get(price);
    if (!row) {
        row = { price, total: 0, outer: 0, inner: 0 };
        p.prices.set(price, row);
    }
    row.total += volume;
    p.total += volume;
    p.amount += price * volume;
    if (side === 1) {
        row.outer += volume;
        p.outer += volume;
    } else if (side === 2) {
        row.inner += volume;
        p.inner += volume;
    }
    if (sod >= p.lastSod) {
        p.lastSod = sod;
        p.lastPrice = price;
    }
    return true;
}

/** 接合點：最後一筆歷史的時間（當日秒數），以及與它同時間的歷史筆數（緩衝裡同時間的要略過這麼多筆） */
export interface FlowJoin {
    lastSod: number;
    sameCount: number;
}

/** 一次 O(n) 彙總歷史逐筆（副圖與分價一起算） */
export function aggregateHistory(h: HistoryTicks, dayUtc: number): { agg: FlowAgg; join: FlowJoin; profile: VolumeProfile } {
    const agg = newFlowAgg();
    const profile = newVolumeProfile();
    const digits = dateDigits(dateOfWallClock(dayUtc));
    const join: FlowJoin = { lastSod: -Infinity, sameCount: 0 };
    const n = h.datetime?.length ?? 0;
    for (let i = 0; i < n; i++) {
        const dt = h.datetime[i];
        if (!dt) continue;
        const sod = tickSecondsOfDay(dt);
        if (!Number.isFinite(sod)) continue;
        if (sod > join.lastSod) {
            join.lastSod = sod;
            join.sameCount = 1;
        } else if (sod === join.lastSod) join.sameCount += 1;
        const price = Number(h.close[i]);
        const volume = Number(h.volume[i]);
        const type = Number(h.tick_type[i]);
        const sided = addFlowTick(agg, dayUtc, sod, price, volume, type);
        // 日期不是查詢的那一天：不放進這一天的分價（總量對不上時畫面會說少了幾張）
        const day = dateDigits(dt);
        if (day === '' || day === digits) addProfileTick(profile, sod, price, volume, sided ? type : 0);
    }
    return { agg, join, profile };
}

/** 緩衝裡的這筆（時間 sod）是否要接在歷史之後；會消耗 join.sameCount */
export function takeAfterJoin(join: FlowJoin, sod: number): boolean {
    if (!Number.isFinite(sod)) return false;
    if (sod < join.lastSod) return false;
    if (sod === join.lastSod && join.sameCount > 0) {
        join.sameCount -= 1;
        return false;
    }
    return true;
}

/** 即時成交是否可計入（再擋一次零股、試撮、沒有量） */
function liveTickUsable(tk: SseTick): boolean {
    return !tk.simtrade && !tk.intraday_odd && tk.volume > 0;
}

/** 回傳是否計入副圖、分價 */
function addLiveTick(agg: FlowAgg, profile: VolumeProfile, dayUtc: number, tk: SseTick): { flow: boolean; profile: boolean } {
    const sod = tickSecondsOfDay(tk.time);
    const price = Number(tk.close);
    const flow = addFlowTick(agg, dayUtc, sod, price, tk.volume, tk.tick_type);
    return { flow, profile: addProfileTick(profile, sod, price, tk.volume, flow ? tk.tick_type : 0) };
}

export interface FlowView {
    times: number[];
    /** 每分鐘外盤、內盤量（張） */
    buy: number[];
    sell: number[];
    /** 累積淨買力 Σ(外盤 − 內盤)（張） */
    cumNet: number[];
    /** 累積大單淨買、小單淨買（張） */
    bigNet: number[];
    smallNet: number[];
    /** time → 索引 */
    index: Map<number, number>;
    totalBuy: number;
    totalSell: number;
}

/** 彙總 → 畫圖用的序列（時間由舊到新）；thrIdx＝大單門檻在 LINE_FLOW_THRESHOLDS 的索引 */
export function flowView(agg: FlowAgg, thrIdx: number): FlowView {
    const ms = [...agg.minutes.values()].sort((a, b) => a.time - b.time);
    const v: FlowView = { times: [], buy: [], sell: [], cumNet: [], bigNet: [], smallNet: [], index: new Map(), totalBuy: 0, totalSell: 0 };
    let cum = 0;
    let big = 0;
    let small = 0;
    for (const m of ms) {
        const bb = m.bigBuy[thrIdx] ?? 0;
        const bs = m.bigSell[thrIdx] ?? 0;
        cum += m.buy - m.sell;
        big += bb - bs;
        small += (m.buy - bb) - (m.sell - bs);
        v.index.set(m.time, v.times.length);
        v.times.push(m.time);
        v.buy.push(m.buy);
        v.sell.push(m.sell);
        v.cumNet.push(cum);
        v.bigNet.push(big);
        v.smallNet.push(small);
        v.totalBuy += m.buy;
        v.totalSell += m.sell;
    }
    return v;
}

/** 外盤比（%）；沒有成交回傳 null */
export function buyRatio(buy: number, sell: number): number | null {
    const total = buy + sell;
    return total > 0 ? (buy / total) * 100 : null;
}

// ---- 記憶體快取＋即時累加 ----

export type FlowStatus = 'loading' | 'ready' | 'error';

interface Entry {
    key: string;
    contract: ContractBase;
    date: string;
    dayUtc: number;
    status: FlowStatus;
    agg: FlowAgg;
    profile: VolumeProfile;
    version: number;
    /** 進行中的下載（含緩衝的即時成交）；null＝沒有 */
    pending: { buffer: SseTick[]; overflow: boolean } | null;
    fetchedAt: number;
    failedAt: number;
    /** 流量造成的空結果：說明文字 */
    quota: string | null;
    /** 取消等流量恢復 */
    stopReset: (() => void) | null;
    /** 偵測到漏量（或緩衝溢出）：下次 retain 或節流到期時重抓 */
    stale: boolean;
    /** 上一筆即時成交的累計量（連續性檢查） */
    lastTotal: number | null;
    /** lastTotal 那一筆的時間（當日秒數） */
    lastTotalSod: number;
    /** 收到 lastTotal 那一筆時的成交訂閱段落；null＝那時沒有訂閱好 */
    lastTotalFeed: string | null;
    /** 成交訂閱目前的段落；lost＝全部斷線後這一檔還沒重新訂閱成功；null＝沒有訂閱 */
    feed: { all: string; own: string; lost: boolean } | null;
    /** 從這一段訂閱起沒有漏：下載開始時的段落，或累計量證實過加總的那一段 */
    sureFeed: string | null;
    /** 目前的資料是何時開始下載的（只算成功的） */
    loadedAt: number;
    /** 使用中的畫面；值＝連只影響分價的成交（集合競價、盤後定價）也要通知 */
    subs: Map<() => void, boolean>;
    lastUsed: number;
    /** 測試／除錯：送出的請求數 */
    requests: number;
}

export interface LineFlowSnapshot {
    status: FlowStatus;
    agg: FlowAgg;
    /** 有變動就加一（畫圖節流用） */
    version: number;
    date: string;
    /** 沒有查到資料是流量造成的（或無法確認）：說明文字 */
    quota: string | null;
}

export interface VolumeProfileSnapshot {
    status: FlowStatus;
    profile: VolumeProfile;
    /** 有變動就加一 */
    version: number;
    date: string;
    quota: string | null;
    /** 下載中（含保留目前資料的重抓） */
    busy: boolean;
    /** 最近一次重抓失敗，畫面上是之前的資料 */
    reloadFailed: boolean;
    /** 即時成交最近一次的當日累計量與它的時間（當日秒數）；還沒收到時 null */
    liveTotal: number | null;
    liveSod: number;
    /** 累計量是在目前這一段成交訂閱收到的：之後沒有中斷過，它還是現在的總量 */
    liveSure: boolean;
    /** 下載開始之後沒有漏接成交的可能（訂閱沒有中斷，或下載時當日已經結束） */
    complete: boolean;
    /** 下載時當日已經結束 */
    dayDone: boolean;
    /** 目前這一段成交訂閱；沒有訂閱好時 null */
    feed: string | null;
}

const entries = new Map<string, Entry>();
let offTick: (() => void) | null = null;
let offFeeds: (() => void) | null = null;

const keyOf = (code: string, digits: string) => `${code}|${digits}`;

/** profileOnly：這筆成交只影響分價，副圖沒有變，不通知副圖 */
function notify(e: Entry, profileOnly = false) {
    e.version += 1;
    for (const [fn, all] of [...e.subs]) if (all || !profileOnly) fn();
}

const feedOf = (e: Entry): string | null => (e.feed && !e.feed.lost ? `${e.feed.all}.${e.feed.own}` : null);

/** 更新這一檔的訂閱段落；回傳有沒有變。全部斷線後登記還在，own 沒變＝還沒接回來（同 lib/price-alert-watch 的 trackFeeds） */
function trackFeed(e: Entry): boolean {
    const before = feedOf(e);
    const [all, own] = (tradeFeedEpoch(e.contract.target_code || e.contract.code) ?? '').split('.');
    if (all === undefined || own === undefined) e.feed = null;
    else e.feed = { all, own, lost: e.feed?.own === own && (e.feed.lost || e.feed.all !== all) };
    return feedOf(e) !== before;
}

/** 目前的資料下載時，當日最後的成交已經結束 */
const dayDone = (e: Entry) => e.loadedAt >= (e.dayUtc + DAY_DONE_SOD - TW_OFFSET_S) * 1000;
const complete = (e: Entry) => dayDone(e) || (feedOf(e) !== null && e.sureFeed === feedOf(e));

/** 這一段訂閱收到的累計量等於加總：到這一筆為止沒有漏 */
function prove(e: Entry) {
    const feed = feedOf(e);
    if (feed === null || e.lastTotalFeed !== feed || e.lastTotal !== e.profile.total) return;
    e.sureFeed = feed;
    e.stale = false;
}

/** 分價開著時成交訂閱中斷過、又接回來：中間可能漏了 */
function checkFeed(e: Entry) {
    if (e.status === 'ready' && feedOf(e) !== null && e.sureFeed !== null && !complete(e) && [...e.subs.values()].includes(true)) markStale(e);
}

/** 只在接回來的那一次處理，不因為別檔的訂閱變動一再重抓。下載中的等下載完，照新的資料判斷 */
function onFeeds() {
    for (const e of [...entries.values()]) if (trackFeed(e) && !e.pending) checkFeed(e);
}

function ensureTickListener() {
    if (offTick) return;
    offFeeds = subscribeFeeds(onFeeds);
    offTick = onAnyTick(tk => {
        const e = entries.get(keyOf(tk.code, dateDigits(tk.date ?? '')));
        if (!e || !liveTickUsable(tk)) return;
        // 連續性：本筆之前的累計量比上一筆的累計量多＝中間漏了成交
        const total = Number(tk.total_volume);
        if (Number.isFinite(total)) {
            if (e.lastTotal !== null && total - tk.volume > e.lastTotal) markStale(e);
            if (e.lastTotal === null || total >= e.lastTotal) {
                e.lastTotalSod = tickSecondsOfDay(tk.time);
                e.lastTotalFeed = feedOf(e);
            }
            e.lastTotal = e.lastTotal === null ? total : Math.max(e.lastTotal, total);
        }
        if (e.pending) {
            if (e.pending.buffer.length < MAX_BUFFER) e.pending.buffer.push(tk);
            else e.pending.overflow = true;
        }
        if (e.status !== 'ready') return;
        const added = addLiveTick(e.agg, e.profile, e.dayUtc, tk);
        prove(e);
        if (added.flow || added.profile) notify(e, !added.flow);
    });
}

function markStale(e: Entry) {
    e.stale = true;
    if (e.subs.size > 0 && !e.pending && Date.now() - e.fetchedAt >= FLOW_GAP_REFETCH_MIN_MS) load(e);
}

/** 流量用完、有人在看：恢復後重抓一次（沒人在看時由下次 retain 重抓） */
function waitForReset(e: Entry) {
    if (e.stopReset || e.pending || e.subs.size === 0 || !isQuotaUsedText(e.quota)) return;
    e.stopReset = onQuotaReset(() => {
        e.stopReset = null;
        load(e);
    });
}

function stopWaiting(e: Entry) {
    e.stopReset?.();
    e.stopReset = null;
}

function load(e: Entry) {
    if (e.pending) return;
    stopWaiting(e);
    const pending = { buffer: [] as SseTick[], overflow: false };
    e.pending = pending;
    e.fetchedAt = Date.now();
    e.stale = false;
    e.requests += 1;
    const startedAt = e.fetchedAt;
    const startFeed = feedOf(e);
    // 第一次下載顯示「讀取中」；重抓（漏量）時保留目前的彙總，換上新的再通知
    if (e.status !== 'ready') {
        e.status = 'loading';
        notify(e);
    }
    confirmEmpty(fetchHistoryTicks(e.contract, e.date), noTimes).then(
        h => {
            if (entries.get(e.key) !== e) return;
            const { agg, join, profile } = aggregateHistory(h, e.dayUtc);
            for (const tk of pending.buffer) {
                if (takeAfterJoin(join, tickSecondsOfDay(tk.time))) addLiveTick(agg, profile, e.dayUtc, tk);
            }
            e.pending = null;
            e.failedAt = 0;
            e.agg = agg;
            e.profile = profile;
            e.status = 'ready';
            e.quota = null;
            e.loadedAt = startedAt;
            e.sureFeed = startFeed;
            // 當日結束後才下載的就是全部：下載期間的訂閱變動不算過期，下次開啟不必再抓一次
            if (dayDone(e)) e.stale = false;
            if (pending.overflow) e.stale = true;
            prove(e);
            checkFeed(e);
            notify(e);
        },
        (error: unknown) => {
            if (entries.get(e.key) !== e) return;
            e.pending = null;
            e.failedAt = Date.now();
            e.quota = quotaMessage(error);
            waitForReset(e);
            // 重抓失敗時保留原本的彙總（仍為過期）；第一次就失敗才顯示錯誤
            if (e.status !== 'ready') e.status = 'error';
            else e.stale = true;
            notify(e);
        },
    );
}

function evict() {
    if (entries.size <= MAX_FLOW_ENTRIES) return;
    const idle = [...entries.values()].filter(e => e.subs.size === 0 && !e.pending).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const e of idle) {
        if (entries.size <= MAX_FLOW_ENTRIES) break;
        entries.delete(e.key);
    }
}

function retainEntry(contract: ContractBase, date: string, onChange: () => void, all: boolean): { entry: Entry; release: () => void } {
    ensureTickListener();
    const digits = dateDigits(date);
    const key = keyOf(contract.code, digits);
    let e = entries.get(key);
    const now = Date.now();
    if (!e) {
        e = {
            key, contract, date, dayUtc: dayStartUtc(digits), status: 'loading', agg: newFlowAgg(), profile: newVolumeProfile(), version: 0,
            pending: null, fetchedAt: 0, failedAt: 0, quota: null, stopReset: null, stale: false, lastTotal: null, lastTotalSod: -Infinity,
            lastTotalFeed: null, feed: null, sureFeed: null, loadedAt: 0, subs: new Map(), lastUsed: now, requests: 0,
        };
        trackFeed(e);
        entries.set(key, e);
        load(e);
        evict();
    } else if (all && e.status === 'ready' && !complete(e)) {
        // 分價：離開期間訂閱中斷過，等不到下一筆成交來發現（收盤後、冷門股）
        e.stale = true;
    }
    if (!e.pending && ((e.status === 'error' && now - e.failedAt >= FLOW_RETRY_MIN_MS)
        || (e.stale && now - e.fetchedAt >= FLOW_GAP_REFETCH_MIN_MS))) {
        load(e);
    }
    const entry = e;
    entry.subs.set(onChange, all);
    entry.lastUsed = now;
    waitForReset(entry);
    return {
        entry,
        release: () => {
            entry.subs.delete(onChange);
            if (entry.subs.size === 0) stopWaiting(entry);
            entry.lastUsed = Date.now();
        },
    };
}

/**
 * 開始使用某檔某日的買賣力彙總：沒有快取（或過期、上次失敗且已過 FLOW_RETRY_MIN_MS）才下載。
 * date：'YYYY-MM-DD'（走勢目前時段的日期）。onChange 在彙總或狀態改變時呼叫（每筆成交都可能呼叫，呼叫端自行節流）。
 */
export function retainLineFlow(contract: ContractBase, date: string, onChange: () => void): { get: () => LineFlowSnapshot; release: () => void } {
    const { entry, release } = retainEntry(contract, date, onChange, false);
    return {
        get: () => ({ status: entry.status, agg: entry.agg, version: entry.version, date: entry.date, quota: entry.quota }),
        release,
    };
}

export interface VolumeProfileHandle {
    get: () => VolumeProfileSnapshot;
    /** 使用者按重新讀取：回傳 0＝已開始（或正在讀），大於 0＝剛讀過，還要等幾毫秒 */
    reload: () => number;
    /** 總量對不上：照「漏了成交」處理（距上次下載 ≥ FLOW_GAP_REFETCH_MIN_MS 才重抓，否則下次開啟時） */
    missing: () => void;
    release: () => void;
}

/** 開始使用某檔某日的分價量：與 retainLineFlow 同一份下載與快取 */
export function retainVolumeProfile(contract: ContractBase, date: string, onChange: () => void): VolumeProfileHandle {
    const { entry: e, release } = retainEntry(contract, date, onChange, true);
    return {
        get: () => ({
            status: e.status, profile: e.profile, version: e.version, date: e.date, quota: e.quota,
            busy: e.pending !== null, reloadFailed: e.status === 'ready' && e.pending === null && e.failedAt > 0,
            liveTotal: e.lastTotal, liveSod: e.lastTotalSod,
            liveSure: feedOf(e) !== null && e.lastTotalFeed === feedOf(e), complete: complete(e), dayDone: dayDone(e), feed: feedOf(e),
        }),
        reload: () => {
            if (e.pending) return 0;
            const wait = e.fetchedAt + FLOW_RETRY_MIN_MS - Date.now();
            if (wait > 0) return wait;
            load(e);
            return 0;
        },
        missing: () => markStale(e),
        release,
    };
}

/** 測試用：某檔某日送出的請求數 */
export function lineFlowRequestsForTest(code: string, date: string): number {
    return entries.get(keyOf(code, dateDigits(date)))?.requests ?? 0;
}

/** 測試用：清掉快取與即時監聽 */
export function resetLineFlowForTest() {
    entries.clear();
    offTick?.();
    offTick = null;
    offFeeds?.();
    offFeeds = null;
}

/** 牆鐘秒數（當 UTC）→ 'YYYY-MM-DD' */
export function dateOfWallClock(t: number): string {
    const d = new Date(Math.floor(t / DAY) * DAY * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
