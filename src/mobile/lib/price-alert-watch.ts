// src/mobile/lib/price-alert-watch.ts — 到價提醒的監看（有提醒才載入；只通知，不下單）
//
// - 只訂閱有提醒的商品的成交，和其他畫面共用同一份訂閱；一檔一檔慢慢訂（和條件單共用券商每 5 秒 50 筆的上限），沒有提醒就全部放掉。
// - 逐筆成交直接比對（onAnyTick），不經過畫面、不重繪。試撮、零股、訂閱中斷前的成交、前一個交易日的價都不算。
// - 訂閱中斷過（剛開 App、斷線、回到前景）就用一次合併的快照補查：現在已超過＝已到價；只有這段期間的新高、新低到過＝離開期間曾到價。
// - 太久沒有成交時也補查一次：別的裝置可能把同一檔退訂了。快照有更新的成交就重新訂閱。
// - 頁面在背景時不通知，先記著，回到前景再通知。好幾則一起到只發一則通知、一聲。

import { isFeedOpen, isOldFrame, subscribeFeeds, tradeFeedEpoch } from '../../lib/book-continuity';
import { ensureContract, getCachedContract } from '../../lib/contracts-cache';
import { matchesSnapshot } from '../../lib/display-book';
import { resendContractQuotes, retainQuote } from '../../lib/quote-ownership';
import { fetchSnapshots } from '../../lib/shioaji';
import { ensureStream, getRegisteredSubscription, getStreamStatus, onAnyTick, subscribeStatusStore } from '../../lib/stream';
import { notify } from '../../lib/trade';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot, SseTick } from '../../lib/types/market';
import { playAlertSound, setAlertSoundNeeded } from './fill-audio';
import { subscribeAlertsChanged } from './price-alert-link';
import { alertNotice, crossedSince, inSession, reached, seenDay, snapshotIsToday, snapshotPrices, tickPrices, tradeIsToday } from './price-alert-rules';
import { claimFired, getAlerts, saveSeen, type AlertHit, type FiredHow, type PriceAlert, type SeenDay } from './price-alerts';

/** 兩次訂閱之間的間隔 */
export const SUBSCRIBE_GAP_MS = 150;
/** 等其他商品一起訂好再補查，最多等這麼久 */
export const OPEN_WAIT_MS = 5_000;
const SETTLE_MS = 800;
/** 兩次補查至少隔多久；讀不到時多久後重試 */
export const CHECK_GAP_MS = 3_000;
export const CHECK_RETRY_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
export const MAINTAIN_MS = 15_000;
/** 交易時間內這麼久沒有成交就補查 */
export const QUIET_MS = 180_000;
/** 快照的成交比收到的新這麼多，才算漏掉（快照與成交到達的先後會差一點） */
const MISSED_MS = 5_000;
/** 一起到的收成一則；兩則通知至少隔多久 */
export const GATHER_MS = 250;
export const NOTICE_GAP_MS = 3_000;

/** watching：正在看；waiting：等連線或訂閱；failed：讀不到商品或訂閱失敗，會再試 */
export type AlertWatchState = 'watching' | 'waiting' | 'failed';

interface Entry {
    code: string;
    alerts: PriceAlert[];
    contract?: ContractInfo;
    /** 實際訂閱的代碼（連續月份是目前的月份） */
    target: string;
    release?: () => void;
    failed: boolean;
    /** 上次補查時的訂閱段落（tradeFeedEpoch）；undefined＝還沒查過 */
    checked?: string | null;
    force: boolean;
    /** 收到成交或補查的時刻（安靜多久用） */
    heardAt: number;
    /** 知道的最後一筆成交時間（成交或快照） */
    knownAt: number;
}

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
let lastNoticeAt = 0;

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
const subscribed = (e: Entry) => !!e.contract && !!getRegisteredSubscription(e.contract.code, 'Tick');
function stateOf(e: Entry): AlertWatchState {
    if (e.failed) return 'failed';
    if (!e.release || getStreamStatus() !== 'live' || !isFeedOpen(e.target, 'Tick', false)) return 'waiting';
    return subscribed(e) ? 'watching' : 'failed';
}
function publish() {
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
        else entries.set(code, { code, alerts, target: code, failed: false, force: false, heardAt: Date.now(), knownAt: 0 });
    }
    const active = new Set([...wanted.values()].flat().map(a => a.id));
    for (const id of offered) if (!active.has(id)) offered.delete(id);
    setAlertSoundNeeded(entries.size > 0);
    index();
    publish();
    void open();
}

/** 一檔一檔訂閱；別的畫面已經訂好的不用等 */
async function open() {
    if (opening) return;
    opening = true;
    try {
        for (;;) {
            const e = [...entries.values()].find(x => !x.release && !x.failed);
            if (!e || !stopAll) return;
            const contract = await ensureContract(e.code).catch(() => undefined);
            if (entries.get(e.code) !== e) continue;
            if (!contract) { e.failed = true; publish(); continue; }
            const target = contract.target_code || contract.code;
            if (!isFeedOpen(target, 'Tick', false)) await sleep(SUBSCRIBE_GAP_MS);
            if (entries.get(e.code) !== e || e.release) continue;
            e.contract = contract;
            e.target = target;
            index();
            e.release = retainQuote(contract, 'Tick');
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
    let quiet = false;
    for (const e of entries.values()) {
        if (e.failed && !e.contract) { e.failed = false; continue; }
        const current = getCachedContract(e.code);
        if (e.contract && current && (current.target_code || current.code) !== e.target) {
            // 連續月份換月：放掉舊的月份，改看新的
            e.release?.();
            e.release = undefined;
            e.contract = undefined;
            e.checked = undefined;
            continue;
        }
        if (!e.release || !e.contract || getStreamStatus() !== 'live' || !isFeedOpen(e.target, 'Tick', false)) continue;
        if (!subscribed(e)) void resendContractQuotes(e.contract).then(publish, () => undefined);
        else if (now - e.heardAt > QUIET_MS && inSession(e.contract, now)) { e.force = true; quiet = true; }
    }
    if (quiet) planCheck();
    publish();
    void open();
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

function planCheck(delay = SETTLE_MS) {
    if (!stopAll) return;
    if (needSince === 0) needSince = Date.now();
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { void check(); }, delay);
}

async function check() {
    if (hidden() || getStreamStatus() !== 'live' || checking) return; // 回到前景、連上、上一次結束時會再排
    const due = [...entries.values()].filter(needsCheck);
    const now = Date.now();
    if (due.length === 0) { needSince = 0; return; }
    const waiting = [...entries.values()].some(e => !e.failed && tradeFeedEpoch(e.target) === null);
    if (waiting && now - needSince < OPEN_WAIT_MS) { planCheck(500); return; }
    if (now - lastCheckAt < CHECK_GAP_MS) { planCheck(lastCheckAt + CHECK_GAP_MS - now); return; }
    checking = true;
    lastCheckAt = now;
    const epochs = new Map(due.map(e => [e, tradeFeedEpoch(e.target)]));
    let next = SETTLE_MS;
    try {
        const list = await Promise.race([
            fetchSnapshots(due.map(e => e.contract!)),
            sleep(REQUEST_TIMEOUT_MS).then(() => { throw new Error('快照逾時'); }),
        ]);
        if (!stopAll) return;
        const kept = new Set<Entry>();
        for (const [e, epoch] of epochs) {
            if (epoch !== null && e.checked === epoch) kept.add(e);
            e.checked = epoch;
            e.force = false;
            e.heardAt = Date.now();
        }
        await apply(due, list, now, kept);
    } catch {
        next = CHECK_RETRY_MS;
    } finally {
        checking = false;
    }
    needSince = 0;
    if ([...entries.values()].some(needsCheck)) planCheck(next);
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
    for (const e of entries.values()) e.force = true;
    planFlush();
    maintain();
    planCheck();
}

/** 開始監看（重複呼叫沒有作用）；回傳停止 */
export function startPriceAlertWatch(): () => void {
    if (stopAll) return stopAll;
    ensureStream();
    const offs = [
        onAnyTick(onTick),
        subscribeAlertsChanged(sync),
        subscribeFeeds(() => { publish(); if ([...entries.values()].some(needsCheck)) planCheck(); }),
        subscribeStatusStore(() => { publish(); if (getStreamStatus() === 'live') planCheck(); }),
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
        needSince = lastCheckAt = lastNoticeAt = 0;
        setAlertSoundNeeded(false);
        index();
        publish();
    };
    sync();
    return stopAll;
}
