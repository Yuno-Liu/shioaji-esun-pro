// src/mobile/components/options/chain-feed.ts — T 字報價的行情：少量的即時五檔，加上一次合併的快照
//
// 券商的訂閱是所有裝置和伺服器的條件單共用的（約 200 筆，5 秒最多 50 次）。這一頁最多用 MAX_SUBS 筆：
// - 只訂五檔、不訂成交；只訂畫面上的 12 檔履約價。前一批還沒真的退訂的也算在內，不會同時超過。
// - 一筆一筆訂，前一筆有結果才訂下一筆；沒訂成功的放掉、不一直重送，連續失敗就停下來，等使用者按重試或重新連線。
// - 離開、退到背景、換到期日、不在交易時段都放掉。
// 其他列的價格和全部的成交價來自一次合併的快照，10 秒一次，只查畫面附近的履約價。
// 畫面上有從來沒讀過的（基準讀到後移到價平、換到期日、捲到遠處）就提早讀一次，但和上一次至少隔 1.5 秒、一次只有一個請求；
// 讀過（或伺服器沒有給）就不算，所以不會一直提早。失敗、流量用完時不提早。
//
// 即時的條件：訂閱成功、連線中、不是試撮、在交易時段內，而且最近 30 秒內確認過這份五檔是現在的（少一項就改用快照，附讀取時間）：
// 訂閱之後收到新的一份，或快照的買賣價和它相同，都算確認。訂閱當下 store 裡已經有的那一份，沒有確認過就不算。
// 別的裝置可能把同一個合約退訂，這裡的連線還在卻收不到新的。兩次快照都和手上同一份不同（停住了），或 30 秒沒有確認過，
// 就重送訂閱：一筆一筆送，同一個合約最快一分鐘一次，直到恢復為止。
//
// 每一格自己訂閱自己的內容（subscribe／view），密集的報價只重繪那一格，不經過頁面。

import { isFeedHeld, isFeedOpen, isOldFrame } from '../../../lib/book-continuity';
import { matchesSnapshot } from '../../../lib/display-book';
import { resendContractQuotes, retainQuote } from '../../../lib/quote-ownership';
import { confirmEmpty, isQuotaUsedText, noRows, onQuotaReset } from '../../../lib/quote-quota';
import { fetchSnapshots } from '../../../lib/shioaji';
import { getQuote, getRegisteredSubscriptions, getStreamStatus, subscribeQuoteStore, subscribeStatusStore } from '../../../lib/stream';
import type { ContractBase, ContractInfo } from '../../../lib/types/contract';
import type { Snapshot, SseBidAsk } from '../../../lib/types/market';
import { inSession } from '../../lib/price-alert-rules';
import { BOOK_QUIET_MS } from '../../lib/quiet-book';
import { bookMatches, chainSession, LIVE_CAP, NO_VIEW, pickReference, sameView, sideView, type ChainReference, type ChainSession, type SideView } from './chain-model';

/** 這一頁同時最多幾筆訂閱（12 檔 × 買賣權） */
export const MAX_SUBS = LIVE_CAP * 2;
/** 兩次訂閱至少隔多久：5 秒最多 25 次，留一半給其他裝置與條件單 */
export const SUB_GAP_MS = 200;
/** 剛放掉一大批時慢一倍：退訂也送往券商，不確定算不算在同一個上限裡，照算（24 筆退訂＋12 筆訂閱） */
const AFTER_DROP_GAP_MS = 400;
const MANY_DROPS = 8;
const DROP_WINDOW_MS = 7_000;
/** 訂閱等多久沒有結果就算失敗 */
export const SUB_WAIT_MS = 10_000;
/** 重送最多等多久：成交與五檔各一次 */
const RESEND_WAIT_MS = 2 * SUB_WAIT_MS;
/** 放掉之後這麼久還開著的，是別的畫面或條件單在用，不再算這一頁的（要比釋放寬限加退訂、退訂失敗 10 秒後再退都久） */
export const LEAVE_WAIT_MS = 12_000;
/** 連續幾筆失敗就停下來 */
const HALT_AFTER = 3;
/** 平常兩次快照隔多久 */
export const SNAPSHOT_GAP_MS = 10_000;
/** 畫面上有從來沒讀過的合約時，兩次快照至少隔多久 */
export const SNAPSHOT_EARLY_GAP_MS = 1_500;
/** 開盤時離開畫面這麼久沒讀的，回到畫面上也提早讀 */
export const REREAD_MS = 30_000;
const SNAPSHOT_GAP_MAX_MS = 60_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;
/** 一格最快多久更新一次 */
export const REPAINT_MS = 250;
/** 多久檢查一次時段 */
export const CLOCK_MS = 5_000;
/** 離開後再回來，這麼久以前的快照不再顯示 */
export const KEEP_MS = 10 * 60_000;
/** 同一個合約重送訂閱至少隔多久 */
export const RESEND_GAP_MS = 60_000;

type SubState = 'off' | 'opening' | 'on' | 'failed';

interface Cell {
    c: ContractInfo;
    snap?: Snapshot;
    askedAt: number | null;
    /** 最近一次查它的時間，伺服器沒有給也算 */
    triedAt: number | null;
    /** 那次快照是在交易時段內讀的：收盤後要再讀一次 */
    askedOpen: boolean;
    sub: SubState;
    release?: () => void;
    timer?: ReturnType<typeof setTimeout>;
    /** 等 timer 的期間又收到新的 */
    waiting?: boolean;
    /** 手上這份五檔，與最近一次確認它是現在的時間 */
    book?: SseBidAsk;
    provenAt: number;
    /** 連續幾次快照和手上這份五檔不同 */
    differs: number;
    /** 從什麼時候確定停住了；收到新的才恢復 */
    lostAt: number | null;
    /** 這次訂閱（或重新連線）的時間 */
    since: number;
    resentAt: number;
    view: SideView;
}

export interface FeedStatus {
    session: ChainSession;
    streaming: boolean;
    /** 沒有訂閱成功的合約數 */
    failed: number;
    /** 訂閱過、但報價停住了的合約數（會自動重送） */
    stalled: number;
    /** 快照讀取失敗的說明 */
    error: string | null;
    /** 最近一次成功的快照 */
    readAt: number | null;
}

export interface FeedWant {
    /** 這個到期的任一合約：判斷時段與最後交易日 */
    probe: ContractInfo;
    underlying: string;
    /** 要即時的合約，先後就是訂閱的順序 */
    live: readonly ContractInfo[];
    /** 快照要查的合約 */
    near: readonly ContractInfo[];
    /** 畫面上看得到的合約：有從來沒讀過的就提早讀快照 */
    screen: readonly ContractInfo[];
}

export function createChainFeed() {
    const cells = new Map<string, Cell>();
    const cellListeners = new Map<string, Set<() => void>>();
    const statusListeners = new Set<() => void>();
    const refListeners = new Set<() => void>();
    /** 已經放掉、但還沒真的退訂的（釋放有寬限） */
    const leaving = new Set<string>();
    /** leaving 最近一次增減的時間 */
    let leavingAt = 0;
    let want: FeedWant | null = null;
    let active = false;
    let offStatus: (() => void) | undefined;
    let clockTimer: ReturnType<typeof setInterval> | undefined;
    let pumpTimer: ReturnType<typeof setTimeout> | undefined;
    let opening: { cell: Cell; since: number } | null = null;
    let heldAt = Number.NEGATIVE_INFINITY;
    let badRun = 0;
    /** 重送訂閱還沒有結果：什麼時候送的 */
    let resending = Number.NEGATIVE_INFINITY;
    /** 最近放掉的時間 */
    let drops: number[] = [];
    let snapTimer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let lastReadAt = Number.NEGATIVE_INFINITY;
    let readFails = 0;
    /** 最近一次讀取沒有成功。離開再回來也不清掉：不因此提早讀 */
    let lastReadFailed = false;
    let stopQuotaWait: (() => void) | null = null;
    let future: ContractInfo | null = null;
    /** 台指期查過了：收盤後不再讀，但沒查過的要讀一次 */
    let futureTried = false;
    let indexCode = '';
    let indexSnap: Snapshot | undefined;
    let futureSnap: Snapshot | undefined;
    let reference: ChainReference | null = null;
    /** 讀過一次基準了（成功或失敗） */
    let refTried = false;
    let status: FeedStatus = { session: 'closed', streaming: false, failed: 0, stalled: 0, error: null, readAt: null };

    const open = (now = Date.now()) => !!want && inSession(want.probe, now);
    const streaming = () => getStreamStatus() === 'live';

    function cellOf(c: ContractInfo): Cell {
        let cell = cells.get(c.code);
        if (!cell) cells.set(c.code, cell = { c, askedAt: null, triedAt: null, askedOpen: false, sub: 'off', provenAt: Number.NEGATIVE_INFINITY, differs: 0, lostAt: null, since: 0, resentAt: 0, view: NO_VIEW });
        return cell;
    }

    /** 收到新的一份就是現在的 */
    function track(cell: Cell): SseBidAsk | undefined {
        const book = getQuote(cell.c.code)?.bidask;
        if (book !== cell.book) {
            cell.book = book;
            cell.provenAt = Date.now();
            cell.lostAt = null;
            cell.differs = 0;
        }
        return book;
    }
    /** 這次訂閱手上的五檔；不保證是現在的 */
    function heldBook(cell: Cell): SseBidAsk | undefined {
        if (cell.sub !== 'on' || !streaming() || !open() || !isFeedOpen(cell.c.code, 'BidAsk', false)) return undefined;
        const book = track(cell);
        return !book || isOldFrame(book) || book.simtrade ? undefined : book;
    }
    /** 確定還在更新的即時五檔 */
    function liveBook(cell: Cell): SseBidAsk | undefined {
        const book = heldBook(cell);
        return cell.lostAt === null && Math.abs(Date.now() - cell.provenAt) < BOOK_QUIET_MS ? book : undefined;
    }
    function refresh(cell: Cell) {
        const next = sideView(cell.c, liveBook(cell), cell.snap, cell.askedAt, Date.now());
        if (sameView(next, cell.view)) return;
        cell.view = next;
        cellListeners.get(cell.c.code)?.forEach(l => l());
    }
    const refreshAll = () => cells.forEach(refresh);

    function publish() {
        const now = Date.now();
        const next: FeedStatus = {
            session: want ? chainSession(want.probe, open(now), now) : 'closed',
            streaming: streaming(),
            // 連續失敗停下來時，還沒訂的也算
            failed: want && active && open(now) ? want.live.filter(c => { const sub = cells.get(c.code)?.sub; return sub === 'failed' || (badRun >= HALT_AFTER && sub !== 'on'); }).length : 0,
            // 剛停住的先不說：重送之後多半馬上恢復
            stalled: want && active && open(now) && streaming() ? want.live.filter(c => { const at = cells.get(c.code)?.lostAt ?? null; return at !== null && Math.abs(now - at) >= CLOCK_MS; }).length : 0,
            error: status.error,
            readAt: status.readAt,
        };
        if ((Object.keys(next) as (keyof FeedStatus)[]).some(k => next[k] !== status[k])) setStatus(next);
        const ref = want && pickReference(want.underlying, indexSnap, futureSnap, now);
        if (ref?.label !== reference?.label || ref?.value !== reference?.value || ref?.time !== reference?.time) {
            reference = ref;
            refListeners.forEach(l => l());
        }
    }
    function setStatus(next: FeedStatus) {
        status = next;
        statusListeners.forEach(l => l());
    }

    // ---- 訂閱 ----

    function drop(cell: Cell, sub: SubState = 'off') {
        if (opening?.cell === cell) opening = null;
        const release = cell.release;
        cell.release = undefined;
        cell.sub = sub;
        clearTimeout(cell.timer);
        cell.timer = undefined;
        cell.lostAt = null;
        cell.differs = 0;
        cell.provenAt = Number.NEGATIVE_INFINITY;
        if (release) {
            leaving.add(cell.c.code);
            leavingAt = Date.now();
            drops.push(Date.now());
            release();
        }
        refresh(cell);
    }
    function onQuote(cell: Cell) {
        track(cell);
        if (cell.timer !== undefined) { cell.waiting = true; return; }
        cell.waiting = false;
        refresh(cell);
        cell.timer = setTimeout(() => {
            cell.timer = undefined;
            if (cell.waiting) onQuote(cell);
        }, REPAINT_MS);
    }
    function hold(cell: Cell) {
        const { code } = cell.c;
        leaving.delete(code);
        cell.sub = 'opening';
        heldAt = Date.now();
        opening = { cell, since: heldAt };
        cell.since = heldAt;
        // 之前留下的那一份不算：放掉到重新訂閱之間可能漏了好幾分鐘（退到背景時計時器會停，不一定真的退訂過）
        cell.book = getQuote(code)?.bidask;
        cell.provenAt = Number.NEGATIVE_INFINITY;
        const offQuote = subscribeQuoteStore(code, () => onQuote(cell));
        const release = retainQuote(cell.c, 'BidAsk');
        cell.release = () => { offQuote(); release(); };
    }
    /** 停住了，或太久沒有確認過：該再送一次訂閱 */
    const needsResend = (cell: Cell, now: number) => cell.sub === 'on' && Math.abs(now - cell.resentAt) >= RESEND_GAP_MS
        && (cell.lostAt !== null || Math.abs(now - Math.max(cell.provenAt, cell.since)) >= BOOK_QUIET_MS);
    function resend(cell: Cell) {
        resending = heldAt = cell.resentAt = Date.now();
        // 失敗也不會有新的五檔：一分鐘後還沒恢復就再送
        void resendContractQuotes(cell.c).catch(() => undefined).finally(() => { resending = Number.NEGATIVE_INFINITY; });
    }
    /** 訂閱失敗時 lib 也會標成有結果了，要看有沒有登記到 */
    const registered = (code: string) => getRegisteredSubscriptions().some(s => s.code === code && s.quote_type === 'BidAsk' && s.intraday_odd !== true);

    function pump() {
        clearTimeout(pumpTimer);
        pumpTimer = undefined;
        const live = active && want && open() ? want.live.slice(0, MAX_SUBS) : [];
        const codes = new Set(live.map(c => c.code));
        let dropped = false;
        for (const cell of cells.values()) {
            if (codes.has(cell.c.code)) continue;
            if (cell.release) { drop(cell); dropped = true; }
            else if (cell.sub === 'failed') cell.sub = 'off';
        }
        const now = Date.now();
        for (const code of leaving) if (!isFeedHeld(code, 'BidAsk', false)) { leaving.delete(code); leavingAt = now; }
        if (Math.abs(now - leavingAt) >= LEAVE_WAIT_MS) leaving.clear();
        if (opening) {
            const { cell, since } = opening;
            const settled = isFeedOpen(cell.c.code, 'BidAsk', false);
            if (!settled && Math.abs(Date.now() - since) < SUB_WAIT_MS) return again();
            opening = null;
            if (settled && registered(cell.c.code)) {
                cell.sub = 'on';
                badRun = 0;
                refresh(cell);
            } else {
                badRun++;
                drop(cell, 'failed');
                dropped = true;
            }
            publish();
        }
        if (!streaming()) return undefined;
        // 放掉和新訂不在同一次做：quote-ownership 每次變動都對一次帳，連著兩次會把失敗的重送一遍
        if (dropped) return again();
        const next = badRun < HALT_AFTER ? live.find(c => (cells.get(c.code)?.sub ?? 'off') === 'off') : undefined;
        const silent = next ? undefined : live.map(cellOf).find(cell => needsResend(cell, now));
        if (!next && !silent) return undefined;
        drops = drops.filter(at => Math.abs(now - at) < DROP_WINDOW_MS);
        const gap = drops.length > MANY_DROPS ? AFTER_DROP_GAP_MS : SUB_GAP_MS;
        // 重送還沒有結果時不送下一筆：排在它後面等，會被誤認成訂閱失敗
        if (Math.abs(now - heldAt) < gap || Math.abs(now - resending) < RESEND_WAIT_MS) return again();
        if (silent) resend(silent);
        else if (next) {
            const held = [...cells.values()].filter(c => c.release).length;
            const others = [...leaving].filter(code => code !== next.code).length;
            if (held + others < MAX_SUBS) hold(cellOf(next));
        }
        return again();
    }
    function again() {
        pumpTimer = setTimeout(pump, SUB_GAP_MS);
    }

    /** 沒訂閱成功的再試一次 */
    function retry() {
        badRun = 0;
        for (const cell of cells.values()) if (cell.sub === 'failed') cell.sub = 'off';
        publish();
        pump();
    }

    // ---- 快照 ----

    /** 畫面上有從來沒讀過、或開盤時很久沒讀的。只算這次會查的：不查的永遠讀不到，會一直提早 */
    function screenUnread({ near, screen }: FeedWant): boolean {
        const asking = new Set(near.map(c => c.code));
        const now = Date.now();
        const trading = open(now);
        return screen.some(c => {
            if (!asking.has(c.code)) return false;
            const tried = cells.get(c.code)?.triedAt ?? null;
            return tried === null || (trading && now - tried > REREAD_MS);
        });
    }

    // 手機的時鐘可能往回調：間隔用差的絕對值、等待最多一個間隔，不會因此停住
    function planRead() {
        clearTimeout(snapTimer);
        snapTimer = undefined;
        if (!active || !want || reading || stopQuotaWait) return;
        // 不在交易時段：讀到收盤後的那一份就不再讀
        if (!open() && (!future || futureTried) && want.near.every(c => { const cell = cells.get(c.code); return cell?.askedAt && !cell.askedOpen; })) return;
        const gap = readFails === 0 ? (!lastReadFailed && screenUnread(want) ? SNAPSHOT_EARLY_GAP_MS : SNAPSHOT_GAP_MS) : Math.min(SNAPSHOT_GAP_MS * 2 ** (readFails - 1), SNAPSHOT_GAP_MAX_MS);
        snapTimer = setTimeout(() => { void read(); }, Math.min(gap, Math.max(0, lastReadAt + gap - Date.now())));
    }

    async function read() {
        if (!active || !want || reading) return;
        reading = true;
        const asked = Date.now();
        const askedOpen = open(asked);
        lastReadAt = asked;
        const { near, underlying } = want;
        const index: ContractBase = { security_type: 'IND', region: 'TW', exchange: 'TSE', code: underlying, target_code: null };
        const futureAsked = future;
        const books = new Map(near.map(c => [c.code, getQuote(c.code)?.bidask]));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const rows = await Promise.race([
                confirmEmpty(fetchSnapshots([index, ...(futureAsked ? [futureAsked] : []), ...near]), noRows),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('報價讀取逾時')), SNAPSHOT_TIMEOUT_MS); }),
            ]);
            const byCode = new Map(rows.map(s => [s.code, s]));
            for (const c of near) apply(cellOf(c), byCode.get(c.code), asked, askedOpen, books.get(c.code));
            indexSnap = byCode.get(underlying) ?? indexSnap;
            if (futureAsked) futureSnap = rows.find(s => matchesSnapshot(s, futureAsked.code, futureAsked.target_code)) ?? futureSnap;
            readFails = 0;
            lastReadFailed = false;
            setStatus({ ...status, error: null, readAt: asked });
        } catch (e) {
            readFails++;
            lastReadFailed = true;
            const quota = isQuotaUsedText(e);
            setStatus({ ...status, error: quota ? (e as Error).message : '報價讀取失敗，會自動再試' });
            if (quota && active) stopQuotaWait = onQuotaReset(() => { stopQuotaWait = null; planRead(); });
        } finally {
            clearTimeout(timer);
            reading = false;
            refTried = true;
            if (futureAsked) futureTried = true;
            refListeners.forEach(l => l());
            publish();
            if (active && pumpTimer === undefined) pump(); // 有停住的就重送
            planRead();
        }
    }

    function apply(cell: Cell, snap: Snapshot | undefined, asked: number, askedOpen: boolean, bookThen: SseBidAsk | undefined) {
        cell.askedOpen = askedOpen;
        cell.triedAt = asked;
        // 回覆裡沒有這個合約：留著之前的（帶著之前的時間）
        if (snap || cell.askedAt === null) cell.askedAt = asked;
        if (snap) {
            cell.snap = snap;
            const book = heldBook(cell);
            // 讀取期間收到新的一份就不比
            if (book && book === bookThen && cell.lostAt === null) {
                const same = bookMatches(cell.c, book, snap);
                if (same) { cell.differs = 0; cell.provenAt = asked; }
                else if (same === false && ++cell.differs >= 2) cell.lostAt = Date.now();
            }
        }
        refresh(cell);
    }

    // ---- 開始與結束 ----

    /** 太久以前讀的不留：不把很久以前的價當成剛才的 */
    function forgetOld() {
        const now = Date.now();
        for (const [code, cell] of cells) {
            if (cell.askedAt === null || now - cell.askedAt <= KEEP_MS) continue;
            cell.snap = undefined;
            cell.askedAt = cell.triedAt = null;
            if (cell.release || cellListeners.get(code)?.size) refresh(cell);
            else cells.delete(code);
        }
        if (refTried && now - lastReadAt > KEEP_MS) {
            indexSnap = futureSnap = undefined;
            reference = null;
            refTried = futureTried = false;
            lastReadAt = Number.NEGATIVE_INFINITY;
            refListeners.forEach(l => l());
        }
    }

    function setActive(on: boolean) {
        if (on === active) return;
        active = on;
        if (!on) {
            offStatus?.();
            offStatus = undefined;
            clearInterval(clockTimer);
            clearTimeout(snapTimer);
            snapTimer = undefined;
            stopQuotaWait?.();
            stopQuotaWait = null;
            pump(); // 全部放掉
            clearTimeout(pumpTimer);
            pumpTimer = undefined;
            return;
        }
        forgetOld();
        leavingAt = Date.now(); // 在背景時退訂可能停住了，從現在重新等
        badRun = 0;
        readFails = 0;
        let was = streaming();
        offStatus = subscribeStatusStore(() => {
            const live = streaming();
            // 重新連線會把登記的全部重訂一遍，從現在起算 30 秒再看
            if (live && !was) for (const cell of cells.values()) cell.since = Date.now();
            refreshAll();
            if (live && !was) retry();
            else publish();
            was = live;
        });
        clockTimer = setInterval(() => {
            refreshAll();
            publish();
            if (pumpTimer === undefined) pump();
            if (snapTimer === undefined) planRead();
        }, CLOCK_MS);
        refreshAll();
        publish();
        pump();
        planRead();
    }

    return {
        setActive,
        forgetOld,
        /** 畫面停下來之後要看的範圍 */
        setWant(next: FeedWant) {
            // 換到期日時指數沒換，價格留著（等下一次快照才會換）
            if (indexCode !== next.underlying) indexSnap = undefined;
            indexCode = next.underlying;
            want = next;
            next.live.forEach(cellOf);
            next.near.forEach(cellOf);
            publish();
            if (!active) return;
            pump();
            planRead();
        },
        /** 台指期近月的商品資料（讀到之後才有） */
        setFuture(c: ContractInfo) {
            if ((c.target_code || c.code) !== (future?.target_code || future?.code)) futureTried = false;
            future = c;
        },
        /** 離開這一頁 */
        stop() {
            setActive(false);
            want = null;
        },
        retry,
        view: (code: string | undefined): SideView => (code ? cells.get(code)?.view : undefined) ?? NO_VIEW,
        subscribe(code: string, listener: () => void): () => void {
            const set = cellListeners.get(code) ?? new Set();
            cellListeners.set(code, set);
            set.add(listener);
            return () => { set.delete(listener); };
        },
        getStatus: () => status,
        subscribeStatus(listener: () => void): () => void { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
        getReference: () => reference,
        /** 基準已經讀過一次（可以開始訂閱；讀不到就用估計的位置） */
        referenceTried: () => refTried || reference !== null,
        subscribeReference(listener: () => void): () => void { refListeners.add(listener); return () => { refListeners.delete(listener); }; },
    };
}

export type ChainFeed = ReturnType<typeof createChainFeed>;

/** 整個 App 一份：離開再回來，10 秒內不會多讀一次，之前的快照也還在 */
export const chainFeed: ChainFeed = createChainFeed();
