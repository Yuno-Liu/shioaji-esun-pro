// src/mobile/lib/price-alert-watch.ts — 到價提醒的監看（有提醒才載入；只通知，不下單）
//
// - 只訂閱有提醒的商品的成交，和其他畫面共用同一份訂閱；一檔一檔慢慢訂（和條件單共用券商每 5 秒 50 筆的上限），沒有提醒就全部放掉。
// - 逐筆成交直接比對（onAnyTick），不經過畫面、不重繪。試撮、零股、訂閱中斷前的成交、前一個交易日的價都不算。
// - 訂閱中斷過（剛開 App、斷線、回到前景）就用一次合併的快照補查：現在已超過＝已到價；只有這段期間的新高、新低到過＝離開期間曾到價。
// - 太久沒有成交時也補查一次：別的裝置可能把同一檔退訂了。快照有更新的成交就重新訂閱。全部商品合起來最多 3 分鐘一次，只在交易時間。
// - 快照回空的或少了某一檔，那一檔不算查過，面板會寫出來。流量用完就等恢復再查。
// - 重新連上後，那一檔重新訂閱成功（或收到之後的成交）才算在看；在那之前寫明還沒在提醒。
// - 重試一次比一次隔得久（最多 10 分鐘）；回到前景重新算起。查無商品、已到期的不再試（gone）。
// - 頁面在背景時不通知，先記著，回到前景再通知。好幾則一起到只發一則通知、一聲。

import { isFeedOpen, isOldFrame, subscribeFeeds, tradeFeedEpoch } from '../../lib/book-continuity';
import { ensureContract, getCachedContract } from '../../lib/contracts-cache';
import { matchesSnapshot } from '../../lib/display-book';
import { resendContractQuotes, retainQuote } from '../../lib/quote-ownership';
import { confirmEmpty, isQuotaUsedText, noRows, onQuotaReset } from '../../lib/quote-quota';
import { fetchSnapshots } from '../../lib/shioaji';
import { ensureStream, getRegisteredSubscriptions, getStreamStatus, onAnyTick, subscribeStatusStore } from '../../lib/stream';
import { notify } from '../../lib/trade';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot, SseTick } from '../../lib/types/market';
import { playAlertSound, setAlertSoundNeeded } from './fill-audio';
import { subscribeAlertsChanged } from './price-alert-link';
import { alertNotice, crossedSince, expired, inSession, reached, seenDay, snapshotIsToday, snapshotPrices, tickPrices, tradeIsToday } from './price-alert-rules';
import { claimFired, getAlerts, saveSeen, type AlertHit, type FiredHow, type PriceAlert, type SeenDay } from './price-alerts';

/** 兩次訂閱之間的間隔 */
export const SUBSCRIBE_GAP_MS = 150;
/** 等其他商品一起訂好再補查，最多等這麼久 */
export const OPEN_WAIT_MS = 5_000;
const SETTLE_MS = 800;
/** 兩次補查至少隔多久 */
export const CHECK_GAP_MS = 3_000;
/** 失敗後第一次多久後重試；之後每次加倍，最多隔 RETRY_MAX_MS */
export const CHECK_RETRY_MS = 10_000;
export const RETRY_MAX_MS = 600_000;
const retryPause = (tries: number, first = CHECK_RETRY_MS) => Math.min(first * 2 ** (tries - 1), RETRY_MAX_MS);
/** 同時查幾個商品的資料；一個查太久就先放下，晚點再試 */
const LOOKUPS_AT_ONCE = 3;
export const LOOKUP_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
export const MAINTAIN_MS = 15_000;
/** 交易時間內這麼久沒有成交就補查；全部商品合起來也最多這麼久一次 */
export const QUIET_MS = 180_000;
/** 快照的成交比收到的新這麼多，才算漏掉（快照與成交到達的先後會差一點） */
const MISSED_MS = 5_000;
/** 一起到的收成一則；兩則通知至少隔多久 */
export const GATHER_MS = 250;
export const NOTICE_GAP_MS = 3_000;

/** watching：正在看；unchecked：正在看，但漏掉的那段還沒查到；waiting：等商品資料、連線或訂閱（含重新連上後還沒重新訂閱成功）；failed：讀不到商品或訂閱失敗，會再試；gone：商品已經沒有了，不再試 */
export type AlertWatchState = 'watching' | 'unchecked' | 'waiting' | 'failed' | 'gone';

interface Entry {
    code: string;
    alerts: PriceAlert[];
    contract?: ContractInfo;
    /** 實際訂閱的代碼（連續月份是目前的月份） */
    target: string;
    release?: () => void;
    /** 商品資料：上次沒讀到、連續幾次、什麼時候可以再讀（Infinity＝正在讀） */
    failed: boolean;
    lookups: number;
    lookAt: number;
    /** 查無商品或已到期 */
    gone: boolean;
    /** 沒訂閱成功時重送：連續幾次、什麼時候可以再送（Infinity＝正在送） */
    resends: number;
    resendAt: number;
    /** 上次補查時的訂閱段落（tradeFeedEpoch）；undefined＝還沒查過 */
    checked?: string | null;
    force: boolean;
    /** 太久沒有成交，這一輪一起查 */
    quiet: boolean;
    /** 上次補查沒查到這一檔：連續幾次、什麼時候可以再查、那次的訂閱段落 */
    misses: number;
    checkAt: number;
    missedEpoch?: string | null;
    /** 收到成交或補查的時刻（安靜多久用） */
    heardAt: number;
    /** 知道的最後一筆成交時間（成交或快照） */
    knownAt: number;
}

/** 送出補查時的狀態 */
interface Asked { e: Entry; c: ContractInfo; epoch: string | null; force: boolean; quiet: boolean }

const entries = new Map<string, Entry>();
/** 成交代碼 → 監看中的商品（連續月份用實際月份的代碼收成交） */
let byCode = new Map<string, Entry[]>();
const hits = new Map<string, AlertHit>();
/** 已經送去通知的，不再比對 */
const offered = new Set<string>();
let stopAll: (() => void) | null = null;
let opening = false;
let checking = false;
let checkTimer: ReturnType<typeof setTimeout> | undefined;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let needSince = 0;
let lastCheckAt = 0;
let lastQuietAt = 0;
let lastNoticeAt = 0;
/** 查詢流量用完：不查，等恢復（呼叫它＝不等了） */
let stopQuotaWait: (() => void) | null = null;

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// ---- 給面板看的狀態 ----

let states: ReadonlyMap<string, AlertWatchState> = new Map();
const stateListeners = new Set<() => void>();
export const getAlertWatchStates = () => states;
export function subscribeAlertWatchStates(listener: () => void): () => void {
    stateListeners.add(listener);
    return () => { stateListeners.delete(listener); };
}
/** 訂閱成功的整股成交，用實際代碼：同一個月份共用一份，登記的可能是別的畫面用的代碼（TXFR1 與 TXFA7） */
const tickTargets = () => new Set(getRegisteredSubscriptions().filter(s => s.quote_type === 'Tick' && s.intraday_odd !== true && s.region !== 'US').map(s => String(s.target_code || s.code)));
const subscribed = (e: Entry) => tickTargets().has(e.target);

/**
 * 每一檔成交的訂閱段落（tradeFeedEpoch 的「全部中斷次數.這一檔的次數」）。斷線時登記的訂閱還在，看不出有沒有接回來：
 * 全部中斷了、這一檔的次數還沒變，就是還沒重新訂閱成功，記下中斷的時刻（lostAt）。
 * 別的畫面在看的也一起記：中斷之後才設的提醒，也要知道還沒接回來。
 */
const feeds = new Map<string, { all: string; own: string; lostAt?: number }>();
function trackFeeds() {
    const targets = tickTargets();
    for (const code of feeds.keys()) if (!targets.has(code)) feeds.delete(code);
    for (const code of targets) {
        const [all, own] = (tradeFeedEpoch(code) ?? '').split('.');
        const feed = feeds.get(code);
        if (all === undefined || own === undefined) feeds.delete(code);
        else if (feed?.own !== own) feeds.set(code, { all, own });
        else if (feed.all !== all) feeds.set(code, { all, own, lostAt: Date.now() });
    }
}
const lostAt = (e: Entry) => feeds.get(e.target)?.lostAt;
function stateOf(e: Entry): AlertWatchState {
    if (e.gone) return 'gone';
    if (e.failed) return 'failed';
    if (!e.release || getStreamStatus() !== 'live' || !isFeedOpen(e.target, 'Tick', false) || lostAt(e) !== undefined) return 'waiting';
    if (!subscribed(e)) return 'failed';
    return e.misses > 0 || (stopQuotaWait && needsCheck(e)) ? 'unchecked' : 'watching';
}
function publish() {
    trackFeeds();
    const next = new Map([...entries.values()].map(e => [e.code, stateOf(e)]));
    if (next.size === states.size && [...next].every(([k, v]) => states.get(k) === v)) return;
    states = next;
    stateListeners.forEach(l => l());
}

// ---- 訂閱 ----

function index() {
    byCode = new Map();
    for (const e of entries.values()) for (const code of new Set([e.code, e.target])) byCode.set(code, [...(byCode.get(code) ?? []), e]);
}

function sync() {
    if (!stopAll) return;
    const wanted = new Map<string, PriceAlert[]>();
    for (const a of getAlerts()) if (a.state === 'active') wanted.set(a.code, [...(wanted.get(a.code) ?? []), a]);
    for (const [code, e] of entries) if (!wanted.has(code)) { e.release?.(); entries.delete(code); }
    for (const [code, alerts] of wanted) {
        const e = entries.get(code);
        if (e) e.alerts = alerts;
        else entries.set(code, { code, alerts, target: code, failed: false, lookups: 0, lookAt: 0, gone: false, resends: 0, resendAt: 0, force: false, quiet: false, misses: 0, checkAt: 0, heardAt: Date.now(), knownAt: 0 });
    }
    const active = new Set([...wanted.values()].flat().map(a => a.id));
    for (const id of offered) if (!active.has(id)) offered.delete(id);
    setAlertSoundNeeded(entries.size > 0);
    index();
    publish();
    lookUp();
    void open();
}

/** 讀商品資料，和訂閱分開：一檔讀得慢不擋別檔。手上已經有的（別的畫面讀到了）馬上用，不佔名額、不等重試時間 */
function lookUp() {
    const now = Date.now();
    const busy = [...entries.values()].filter(e => e.lookAt === Infinity).length;
    let room = LOOKUPS_AT_ONCE - busy;
    for (const e of entries.values()) {
        if (e.contract || e.gone || e.lookAt === Infinity) continue;
        if (!getCachedContract(e.code) && (e.lookAt > now || --room < 0)) continue;
        e.lookAt = Infinity;
        Promise.race([ensureContract(e.code), sleep(LOOKUP_TIMEOUT_MS).then(() => undefined)]).then(c => found(e, c), (error: unknown) => {
            // 404：到期、下市，再查也沒有
            if ((error as { status?: unknown } | null)?.status === 404) e.gone = true;
            found(e, undefined);
        });
    }
}
function found(e: Entry, contract: ContractInfo | undefined) {
    if (entries.get(e.code) !== e) return;
    e.failed = !contract;
    e.lookups = contract ? 0 : e.lookups + 1;
    e.lookAt = contract ? 0 : Date.now() + retryPause(e.lookups);
    if (contract && expired(contract, Date.now())) e.gone = true;
    else if (contract) {
        e.contract = contract;
        e.target = contract.target_code || contract.code;
        index();
    }
    publish();
    lookUp();
    void open();
}
/** 放掉訂閱與商品資料：換月或已到期 */
function drop(e: Entry) {
    e.release?.();
    e.release = undefined;
    e.contract = undefined;
    e.checked = undefined;
}

/** 一檔一檔訂閱；別的畫面已經訂好的不用等 */
async function open() {
    if (opening) return;
    opening = true;
    try {
        for (;;) {
            const e = [...entries.values()].find(x => x.contract && !x.release);
            if (!e || !stopAll) return;
            if (!isFeedOpen(e.target, 'Tick', false)) await sleep(SUBSCRIBE_GAP_MS);
            if (entries.get(e.code) !== e || !e.contract || e.release) continue;
            e.release = retainQuote(e.contract, 'Tick');
            planCheck();
            publish();
        }
    } finally {
        opening = false;
    }
}

function maintain() {
    if (hidden() || entries.size === 0) return;
    const now = Date.now();
    const quietTurn = now - lastQuietAt >= QUIET_MS && !stopQuotaWait && !checking;
    const quiet: Entry[] = [];
    for (const e of entries.values()) {
        e.quiet = false;
        const current = getCachedContract(e.code);
        if (e.gone) {
            // 別的畫面又讀到了（例如最後交易日順延）：重新開始
            if (current && !expired(current, now)) { e.gone = false; e.lookups = e.lookAt = 0; }
            continue;
        }
        if (!e.contract) continue;
        if (expired(current ?? e.contract, now)) { drop(e); e.gone = true; continue; }
        // 連續月份換月：放掉舊的月份，改看新的
        if (current && (current.target_code || current.code) !== e.target) { drop(e); continue; }
        if (!e.release || getStreamStatus() !== 'live' || !isFeedOpen(e.target, 'Tick', false)) continue;
        if (!subscribed(e)) { if (now >= e.resendAt) resend(e); continue; }
        e.resends = e.resendAt = 0;
        // 太久沒有成交，或上次沒查到（還在等著查的不用）
        if (quietTurn && !needsCheck(e) && (now - e.heardAt > QUIET_MS || e.misses > 0) && inSession(e.contract, now)) quiet.push(e);
    }
    // 有一檔該查了，就全部一起查
    if (quiet.some(e => now >= e.checkAt)) {
        for (const e of quiet) e.quiet = true;
        lastQuietAt = now;
        planCheck();
    }
    publish();
    lookUp();
    void open();
}
function resend(e: Entry) {
    e.resends++;
    e.resendAt = Infinity;
    void resendContractQuotes(e.contract!).catch(() => undefined).then(() => { e.resendAt = Date.now() + retryPause(e.resends); publish(); });
}

// ---- 比對 ----

function onTick(t: SseTick) {
    const list = byCode.get(t.code);
    if (!list || t.simtrade || t.intraday_odd || isOldFrame(t)) return;
    const now = Date.now();
    for (const e of list) {
        if (!e.contract) continue;
        e.heardAt = now;
        const p = tickPrices(e.contract, t, now);
        if (!p) continue;
        e.knownAt = p.at;
        // 收到中斷之後的成交：已經接回來了
        const lost = lostAt(e);
        if (lost !== undefined && p.at >= lost) { delete feeds.get(e.target)!.lostAt; publish(); }
        for (const a of e.alerts) {
            if (offered.has(a.id) || !reached(a, p.price, p.reference)) continue;
            if (!tradeIsToday(e.contract, p.at, now)) break;
            offer(a.id, p.price, hidden() ? 'away' : 'live');
        }
    }
}

function offer(id: string, price: number, how: FiredHow) {
    offered.add(id);
    hits.set(id, { id, price, how });
    planFlush();
}
function planFlush() {
    if (flushTimer !== undefined || hidden() || hits.size === 0) return;
    flushTimer = setTimeout(() => { flushTimer = undefined; void flush(); }, Math.max(GATHER_MS, lastNoticeAt + NOTICE_GAP_MS - Date.now()));
}
async function flush() {
    if (hidden() || hits.size === 0 || !stopAll) return;
    const batch = [...hits.values()];
    hits.clear();
    lastNoticeAt = Date.now();
    // 先記成已通知並存好，才通知
    const fired = await claimFired(batch).catch(() => []);
    if (fired.length === 0) return;
    notify(alertNotice(fired, getCachedContract));
    playAlertSound();
}

// ---- 補查 ----

const needsCheck = (e: Entry) => {
    if (!e.contract) return false;
    const epoch = tradeFeedEpoch(e.target);
    return e.force || e.checked === undefined || (epoch !== null && epoch !== e.checked);
};

/** 沒查到的要等一段時間；中間又斷過線的馬上可以查 */
const dueCheck = (e: Entry, now: number) => needsCheck(e) && (now >= e.checkAt || tradeFeedEpoch(e.target) !== e.missedEpoch);

function planCheck(delay = SETTLE_MS) {
    if (!stopAll) return;
    if (needSince === 0) needSince = Date.now();
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { void check(); }, delay);
}

/** 還有沒查到的：到時候再查 */
function planRetry() {
    const left = [...entries.values()].filter(needsCheck);
    if (left.length === 0 || stopQuotaWait) return;
    const now = Date.now();
    planCheck(left.some(e => dueCheck(e, now)) ? SETTLE_MS : Math.max(SETTLE_MS, Math.min(...left.map(e => e.checkAt)) - now));
}

/** 這次沒查到這一檔。太久沒有成交才查的（quiet），等下一輪再查 */
function miss({ e, epoch, force, quiet }: Asked) {
    e.force ||= force;
    e.misses++;
    e.missedEpoch = epoch;
    e.checkAt = Date.now() + retryPause(e.misses, quiet ? QUIET_MS : CHECK_RETRY_MS);
}

function endQuotaWait() {
    stopQuotaWait?.();
    stopQuotaWait = null;
}

async function check() {
    if (hidden() || getStreamStatus() !== 'live' || checking || stopQuotaWait) return; // 回到前景、連上、上一次結束、流量恢復時會再排
    const now = Date.now();
    const quiet = (e: Entry) => e.quiet && !!e.contract && inSession(e.contract, now);
    if (![...entries.values()].some(e => dueCheck(e, now) || quiet(e))) { needSince = 0; planRetry(); return; }
    const waiting = [...entries.values()].some(e => !e.failed && !e.gone && tradeFeedEpoch(e.target) === null);
    if (waiting && now - needSince < OPEN_WAIT_MS) { planCheck(500); return; }
    if (now - lastCheckAt < CHECK_GAP_MS) { planCheck(lastCheckAt + CHECK_GAP_MS - now); return; }
    // 要查就一次查完，還沒到重試時間的也一起
    const due = [...entries.values()].filter(e => needsCheck(e) || quiet(e));
    const asked = due.map((e): Asked => ({ e, c: e.contract!, epoch: tradeFeedEpoch(e.target), force: e.force, quiet: e.quiet }));
    // 送出之後才回到前景的（force 又變 true）要再查一次
    for (const e of due) e.force = false;
    checking = true;
    lastCheckAt = now;
    try {
        const list = await Promise.race([
            confirmEmpty(fetchSnapshots(asked.map(a => a.c)), noRows),
            sleep(REQUEST_TIMEOUT_MS).then(() => { throw new Error('快照逾時'); }),
        ]);
        if (!stopAll) return;
        const kept = new Set<Entry>();
        const answered: Entry[] = [];
        for (const a of asked) {
            const { e, c, epoch } = a;
            if (e.contract !== c) continue; // 中途換月或已到期
            // 回覆裡沒有這一檔：不算查過
            if (!list.some(s => matchesSnapshot(s, c.code, c.target_code))) { miss(a); continue; }
            answered.push(e);
            if (epoch !== null && e.checked === epoch) kept.add(e);
            e.checked = epoch;
            e.misses = e.checkAt = 0;
            e.heardAt = Date.now();
        }
        await apply(answered, list, now, kept).catch(() => undefined);
    } catch (error) {
        asked.forEach(miss);
        if (stopAll && isQuotaUsedText(error)) stopQuotaWait = onQuotaReset(() => {
            stopQuotaWait = null;
            for (const e of entries.values()) e.checkAt = 0;
            planCheck();
            publish();
        });
    } finally {
        checking = false;
        for (const e of due) e.quiet = false;
    }
    needSince = 0;
    publish();
    planRetry();
}

/** kept：訂閱沒有中斷過、照理不會漏掉成交的 */
async function apply(due: readonly Entry[], list: readonly Snapshot[], askedAt: number, kept: ReadonlySet<Entry>) {
    const seen = new Map<string, SeenDay>();
    const now = Date.now();
    for (const e of due) {
        const c = e.contract;
        const snapshot = c && list.find(s => matchesSnapshot(s, c.code, c.target_code));
        const p = snapshot && snapshotPrices(c, snapshot, now);
        if (!c || !p) continue;
        // 快照有更新的成交、我們卻沒收到：訂閱可能被別的裝置退掉了
        if (kept.has(e) && p.at - e.knownAt > MISSED_MS) void resendContractQuotes(c).catch(() => undefined);
        if (p.at > e.knownAt) e.knownAt = p.at;
        if (!snapshotIsToday(c, p.at, now)) continue;
        for (const a of e.alerts) {
            // 送出查詢之後才設的，這份快照比它舊
            if (offered.has(a.id) || a.createdAt > askedAt) continue;
            if (reached(a, p.price, p.reference)) { offer(a.id, p.price, 'now'); continue; }
            const crossed = crossedSince(c, a, p);
            if (crossed !== null) offer(a.id, crossed, 'away');
            else seen.set(a.id, seenDay(c, p));
        }
    }
    if (seen.size > 0) await saveSeen(seen);
}

// ---- 開始與結束 ----

function onVisibility() {
    if (hidden()) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        for (const h of hits.values()) if (h.how === 'live') h.how = 'away';
        return;
    }
    endQuotaWait();
    for (const e of entries.values()) {
        e.force = true;
        // 還沒查到的先不說在提醒中
        e.misses = Math.min(e.misses, 1);
        e.checkAt = 0;
        // 正在讀的可能在背景停住了：這次沒讀到，也從頭算起
        e.lookups = 0;
        if (e.lookAt !== Infinity) e.lookAt = 0;
        if (e.resendAt !== Infinity) e.resends = e.resendAt = 0;
    }
    planFlush();
    maintain();
    planCheck();
}

/** 開始監看（重複呼叫沒有作用）；回傳停止 */
export function startPriceAlertWatch(): () => void {
    if (stopAll) return stopAll;
    ensureStream();
    let live = getStreamStatus() === 'live';
    const offs = [
        onAnyTick(onTick),
        subscribeAlertsChanged(sync),
        subscribeFeeds(() => { publish(); if ([...entries.values()].some(needsCheck)) planCheck(); }),
        subscribeStatusStore(() => {
            const before = live;
            live = getStreamStatus() === 'live';
            publish();
            if (!live) return;
            // 剛連上：沒讀到的商品資料早一點再試
            if (!before) for (const e of entries.values()) if (e.lookAt !== Infinity) e.lookAt = Math.min(e.lookAt, Date.now() + CHECK_RETRY_MS);
            planCheck();
        }),
    ];
    const timer = setInterval(maintain, MAINTAIN_MS);
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility);
    stopAll = () => {
        stopAll = null;
        offs.forEach(off => off());
        clearInterval(timer);
        clearTimeout(checkTimer);
        clearTimeout(flushTimer);
        flushTimer = undefined;
        if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility);
        for (const e of entries.values()) e.release?.();
        entries.clear();
        hits.clear();
        offered.clear();
        endQuotaWait();
        needSince = lastCheckAt = lastQuietAt = lastNoticeAt = 0;
        setAlertSoundNeeded(false);
        index();
        publish();
    };
    sync();
    return stopAll;
}
