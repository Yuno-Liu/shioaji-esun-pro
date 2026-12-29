// src/cond/server/engine.ts — fork：把核心、行情、送單、對帳接起來。
//
// 核心由外部注入（main.ts），本檔不匯入核心實作。讀取一律先完成，再把結果同步交給核心。

import { randomBytes, randomUUID } from 'node:crypto';
import type { Core, PrepareFacts } from '../core/contract';
import type {
    ConfirmOffer, ContractRef, CoreInput, DispatchOutcome, Env, Gates, IntentKey, OrderRow, Plan, PositionKey, PositionSnapshot, ReasonCode, SendIntent,
} from '../core/model';
import { INFO_FRESH_MS } from '../core/model';
import { instantOf, inWatchHours, ORDERS_OVER, taipeiDate } from '../core/time';
import type { StockPosition } from '../../lib/types/portfolio';
import { AccountBook } from './accounts';
import { sleep, taipei, type Clock } from './clock';
import type { EngineConfig } from './config';
import { Dispatcher, type InfoView } from './dispatcher';
import { EngineHost, type NonJournalEffect } from './engine-host';
import { EpochLock } from './epoch';
import { FactsStore } from './facts';
import { Feed } from './feed';
import { HttpClient } from './http-request';
import { Journal } from './journal';
import { LastGood } from './last-good';
import type { Logger } from './logger';
import { dealOf, mapOrderEvent, mapPositions, mapTrades } from './order-map';
import { SidecarClient, type SidecarInfo } from './sidecar-client';

export interface EngineOptions {
    config: EngineConfig;
    core: Core;
    clock: Clock;
    log: Logger;
    /** 取得世代後到開始送單的等待，要大於送單逾時（預設 15 秒） */
    sendDelayMs?: number;
    /** 取得世代後，等前一個實例可能正在寫的那一筆落盤，再讀日誌 */
    takeoverSettleMs?: number;
    /** 網頁服務很久連不到，而且沒有委託在等回應：結束程式，由容器的重啟政策重新加入網路 */
    onWebLost?: () => void;
}

const TICK_MS = 1_000;
const SLEEP_JUMP_MS = 15_000;
const WEB_POLL_MS = 5_000;
const WEB_FAILURES = 3;
/** 連續失敗這麼多次（2 分鐘）：網頁服務重啟後，這個容器仍留在舊的網路命名空間，等下去不會恢復 */
const WEB_LOST_FAILURES = 24;
const PORTFOLIO_MS = 30_000;
const INFO_REFRESH_MS = 10_000;
const ACCOUNTS_MS = 5 * 60_000;
const ROTATE_CHECK_MS = 60_000;
const CLOSE_RETRY_MS = 60_000;
/** 送出前重讀買賣價最多等這麼久，不讓停損卡在這裡 */
const PREPARE_QUOTE_MS = 1_500;
const REPORT_SETTLE_MS = 300;
/** 券商在成交後約 0.5 秒內可能還回舊庫存；核心要求晚於 1 秒 */
const FILL_SETTLE_MS = 1_300;
/** 庫存查詢的最短間隔；出場送單前的讀取除外 */
const POSITIONS_GAP_MS = 1_500;
/** 庫存讀取超過這麼久算慢：不再擋住下一次讀取，期間有成交的內容也不採用 */
const POSITIONS_SLOW_MS = 2_000;
/** 出場送單前最多等庫存這麼久；之後用當天最近一次的，不耽擱停損 */
const EXIT_POSITIONS_WAIT_MS = 3_000;
/** 建立條件與查詢可賣數量時最多等這麼久（頁面的讀取逾時是 8 秒） */
const QUERY_POSITIONS_WAIT_MS = 5_000;
/** 庫存突然變成 0：至少隔這麼久再讀一次才相信 */
const ZERO_RECHECK_MS = 1_000;
/** 讀不到 /info 時，隔多久再試一次觸發流程 */
const PREPARE_RETRY_MS = 500;
/** 送出結果不明後，向券商對帳的時間；之後每 5 分鐘 */
const REFRESH_STEPS_MS = [15_000, 60_000];
const REFRESH_EVERY_MS = 5 * 60_000;
/** 14:30 後核對成交沒有交代的委託：每 2 分鐘一次，最多這麼多次 */
const CLOSING_EVERY_MS = 2 * 60_000;
const CLOSING_TRIES = 10;
/** 刪單後正常會由一般的清單說明數量；過這麼久還沒有才向券商更新 */
const CANCEL_GRACE_MS = 15_000;
const PRE_OPEN = 8 * 60 + 30;
/** 13:15 之後不啟動，避免對帳期間的停損被 sidecar 擋住 */
const REFRESH_UNTIL = 13 * 60 + 15;

export const LIVE_PLAN: ReadonlySet<Plan['status']> = new Set(['armed', 'paused', 'held', 'suspended', 'needsConfirm', 'firing']);

/** 條件對應的部位；進場條件是它會建立的那個部位 */
export const positionOf = ({ env, account, contract, action }: Pick<Plan, 'env' | 'contract' | 'action'> & { account: Pick<Plan['account'], 'key'> }): PositionKey => ({
    env, accountKey: account.key, code: contract.code, cond: action.cond,
    exitSide: action.intent === 'exit' ? action.side : action.side === 'Buy' ? 'Sell' : 'Buy',
});

/** 同時間的多個需求共用一次讀取，但一定是在提出需求之後才開始的讀取 */
class SharedRead<T> {
    private running: Promise<T> | null = null;
    private next: Promise<T> | null = null;
    private startedAt = -Infinity;
    /** stuck：進行中的那次超過這麼久還沒回來，就不再等它，另開一次 */
    constructor(private readonly read: () => Promise<T>, private readonly stuck?: { clock: Clock; ms: number }) {}

    request(): Promise<T> {
        if (!this.running) return this.begin();
        const ended = this.running.then(() => undefined, () => undefined);
        const { stuck } = this;
        const free = stuck ? Promise.race([ended, sleep(stuck.clock, this.startedAt + stuck.ms - stuck.clock.now())]) : ended;
        this.next ??= free.then(() => {
            this.next = null;
            return this.begin();
        });
        return this.next;
    }

    private begin(): Promise<T> {
        this.startedAt = this.stuck?.clock.now() ?? -Infinity;
        const current = this.read();
        this.running = current;
        const clear = () => { if (this.running === current) this.running = null; };
        current.then(clear, clear);
        return current;
    }
}

/** 部位的識別 */
const keyOf = (p: PositionKey): string => [p.env, p.accountKey, p.code, p.cond, p.exitSide].join('|');

export class Engine {
    readonly config: EngineConfig;
    readonly core: Core;
    readonly clock: Clock;
    readonly log: Logger;
    readonly client: SidecarClient;
    readonly accounts = new AccountBook();
    readonly facts: FactsStore;
    host!: EngineHost;
    feed!: Feed;
    dispatcher!: Dispatcher;
    webReachable = true;
    /** 啟動時的帳戶、委託、庫存都讀過，並開始收行情 */
    ready = false;

    readonly http: HttpClient;
    private lock!: EpochLock;
    private journal!: Journal;
    private info: InfoView | null = null;
    private webFailures = 0;
    /** 這次啟動後曾經連得到網頁服務；從未連上時不結束，避免啟動中或網頁服務壞掉時一直重啟 */
    private webSeen = false;
    private readonly timers: (() => void)[] = [];
    private stopped = false;
    private lastTickAt = 0;
    private readonly due = new Map<string, number>();
    private readonly sessions = new Map<string, string>();
    /** 進行中的 prepare；值用來分辨是哪一次，重試會用同一個鍵 */
    private readonly preparing = new Map<string, symbol>();
    /** 上一次開始準備的時間 */
    private readonly preparedAt = new Map<string, number>();
    private readonly offers = new Map<string, ConfirmOffer>();
    /** 使用者正在看或正要建立的部位，讀庫存時一併補 0 */
    private readonly requested = new Map<string, PositionKey>();
    private readonly issuedTags = new Set<string>();
    private readonly refreshSteps = new Map<IntentKey, number>();
    /** 成交沒有交代的委託：下次向券商更新清單的時間與已試次數 */
    private readonly closing = new Map<IntentKey, { at: number; tries: number }>();
    private readonly reportSubscribed = new Set<string>();
    /** 上一份庫存的原始內容，間隔太短的查詢直接沿用 */
    /** slow：讀了很久，途中有成交時不採用 */
    private lastPositions: { env: Env; startedAt: number; rows: Map<string, StockPosition[]>; slow: boolean } | null = null;
    /** 已併入狀態的委託清單中，最晚開始讀的那份 */
    private lastOrders: { instanceId: string; startedAt: number; rows: OrderRow[] } | null = null;
    private positionsAt = -Infinity;
    private positionsLater: Promise<void> | null = null;
    private readonly held = new Map<string, number>();
    /** 每個部位最近一次讀到的內容是何時開始讀的 */
    private readonly seenAt = new Map<string, number>();
    /** 突然變成 0、還沒確認的部位，與第一次讀到 0 的時間 */
    private readonly doubtful = new Map<string, number>();
    /** 還沒反映在庫存裡的成交回報：`帳戶|商品|買賣` 與時間 */
    private readonly dealtAt = new Map<string, number>();
    private readonly orderReads = new SharedRead(() => this.readOrders(false));
    private readonly positionReads: SharedRead<PositionSnapshot[]>;
    private infoReading: Promise<void> | null = null;

    constructor(private readonly options: EngineOptions) {
        this.config = options.config;
        this.core = options.core;
        this.clock = options.clock;
        this.log = options.log;
        this.http = new HttpClient(options.clock);
        this.positionReads = new SharedRead(() => this.readPositions(), { clock: options.clock, ms: POSITIONS_SLOW_MS });
        this.client = new SidecarClient(this.http, options.config.sidecarUrl, options.config.send, options.clock);
        this.facts = new FactsStore(this.client, options.clock);
    }

    // ───────── 啟動與停止 ─────────

    /** 載入狀態；完成後就能提供查詢。與 sidecar 同步在背景進行 */
    async start(): Promise<void> {
        const { config, clock, core, log } = this;
        this.lock = EpochLock.acquire(config.stateDir);
        const readyAt = clock.now() + (this.options.sendDelayMs ?? 15_000);
        if (this.lock.epoch > 1) await sleep(clock, this.options.takeoverSettleMs ?? 500);
        this.journal = new Journal(config.stateDir);
        this.host = new EngineHost({ core, journal: this.journal, lock: this.lock, clock, log });
        // recover 會產生 effects，要先接好
        const early: NonJournalEffect[] = [];
        this.host.onEffects = effects => { early.push(...effects); };
        const lastGood = new LastGood(config.stateDir);
        const lastGoodAt = lastGood.read(clock.now());
        const writable = this.host.boot(randomUUID());
        this.feed = new Feed({
            client: this.client, clock, log,
            step: input => {
                // 結束時再清一次：斷線期間讀的快照可能已經過時
                if (input.type === 'gapOpened' || input.type === 'gapClosed') this.facts.dropBook(input.contract?.code ?? null);
                this.host.step(input);
            },
            onInfo: (info, at) => this.observeInfo(info, at),
            beforeMarket: mapped => {
                this.facts.noteEvent(mapped);
                const plan = Object.values(this.host.engine.plans).find(p => p.contract.code === mapped.event.code);
                if (plan) this.syncSession(plan.contract);
            },
            onOrderEvent: raw => this.orderEvent(raw),
            onContractsChanged: () => this.facts.invalidate(),
            onGapClosed: () => {
                this.reportSubscribed.clear();
                this.facts.invalidate();
                void this.refreshPortfolio();
            },
            onGood: at => lastGood.write(at),
            bookPrices: code => this.bookPrices(code),
        }, lastGoodAt ?? this.host.previousRecordAt);
        this.dispatcher = new Dispatcher({
            core, host: this.host, client: this.client, facts: this.facts, clock, log, config, readyAt,
            gates: () => this.gates(),
            info: () => this.info,
            refreshInfo: () => this.refreshInfo(),
            account: key => this.accounts.get(key),
            scrub: text => this.accounts.scrub(text),
            onSettled: (intent, outcome) => this.settled(intent, outcome),
            onCancelSettled: () => this.later(REPORT_SETTLE_MS, () => this.refreshOrders()),
        });
        log.info('started', { epoch: this.lock.epoch, seq: this.host.rev, send: config.send, safeMode: !writable });
        // 還沒就緒或在安全模式時也要查，才知道是不是留在舊的網路命名空間
        void this.pollWeb();
        this.timers.push(clock.every(WEB_POLL_MS, () => { void this.pollWeb(); }));
        if (!writable) return;
        this.host.onEffects = effects => this.execute(effects);
        void this.connect(early);
    }

    /** 正常關閉前呼叫；容器停止的寬限期是 10 秒 */
    async drain(): Promise<void> {
        await this.dispatcher?.drain(8_000);
    }

    stop(): void {
        this.stopped = true;
        for (const cancel of this.timers) cancel();
        this.dispatcher?.stop();
        this.feed?.stop();
        this.http.close();
        this.journal?.close();
        this.log.info('stopped');
    }

    /** 環境、帳戶、委託、庫存都讀到之後才開始判斷 */
    private async connect(early: NonJournalEffect[]): Promise<void> {
        for (let delay = 1_000; !this.stopped; delay = Math.min(delay * 2, 15_000)) {
            try {
                await this.refreshInfo();
                if (!this.info) throw new Error('info');
                await this.refreshAccounts();
                // 庫存讀不到或很慢時不必因此停止監看；晚到的照樣併入
                await Promise.all([this.orderReads.request(), this.within(POSITIONS_SLOW_MS, this.positionReads.request()).catch(() => undefined)]);
                break;
            } catch {
                this.log.warn('sidecarNotReady', { retryMs: delay });
                await sleep(this.clock, delay);
            }
        }
        if (this.stopped) return;
        await Promise.all(this.core.watched(this.host.state).map(c => this.loadContract(c)));
        if (this.stopped) return;
        this.ready = true;
        this.lastTickAt = this.clock.now();
        this.execute(early);
        this.feed.setWatched(this.core.watched(this.host.state));
        this.feed.start();
        this.timers.push(this.clock.every(TICK_MS, () => this.tick()));
        this.log.info('ready', { watched: this.feed.health().length });
    }

    private later(ms: number, fn: () => void): void {
        this.clock.after(ms, () => { if (!this.stopped) fn(); });
    }

    // ───────── 環境 ─────────

    get env(): Env | null {
        if (!this.info || this.info.simulation === null) return null;
        if (!this.info.simulation) return 'production';
        // 設定與 sidecar 矛盾時當成未知，不當成模擬
        return this.config.sjProduction === 'false' ? 'simulation' : null;
    }
    get instanceId(): string | null { return this.info?.instanceId ?? null; }

    gates(): Gates {
        return {
            epoch: this.lock.current() ?? -1,
            pausedAll: this.host.engine.pausedAll.on,
            safeMode: !this.host.writable,
            send: this.config.send,
            env: this.env,
            instanceId: this.instanceId,
            infoCheckedAt: this.info?.startedAt ?? null,
            webReachable: this.webReachable,
            clockSkewMs: this.feed.clockSkewMs(),
        };
    }

    private refreshInfo(): Promise<void> {
        this.infoReading ??= (async () => {
            const startedAt = this.clock.now();
            try {
                this.observeInfo(await this.client.info(), startedAt);
            } catch { /* 保留上次的內容；過期由閘門擋下 */ } finally {
                this.infoReading = null;
            }
        })();
        return this.infoReading;
    }

    private observeInfo(info: SidecarInfo, startedAt: number): void {
        const before = this.info;
        if (this.stopped || (before && startedAt < before.startedAt)) return;
        this.info = { ...info, startedAt };
        // 讀不到 instance 時保留最後一個已知的，換程序才不會漏掉
        const known = before?.instanceId ?? this.lastInstance;
        if (info.instanceId) this.lastInstance = info.instanceId;
        const changed = known !== null && info.instanceId !== null && known !== info.instanceId;
        this.host.step({ type: 'gates', now: this.clock.now(), gates: this.gates() });
        if (!changed) return;
        // 是否全部暫停由核心依時段與未結的委託決定
        this.log.warn('instanceChanged');
        this.reportSubscribed.clear();
        this.facts.invalidate();
        void this.refreshAccounts().then(() => this.refreshPortfolio(), () => undefined);
        this.feed.instanceChanged();
    }
    private lastInstance: string | null = null;

    private async refreshAccounts(): Promise<void> {
        this.accounts.replace(await this.client.accounts());
    }

    private async pollWeb(): Promise<void> {
        let ok = false;
        try {
            const reply = await this.http.send({ method: 'GET', url: this.config.webHealthUrl, timeoutMs: 2_000, maxBytes: 64 * 1024 });
            ok = reply.status >= 200 && reply.status < 300;
        } catch { /* 連不到就是失敗 */ }
        if (this.stopped) return;
        this.webSeen ||= ok;
        this.webFailures = ok ? 0 : this.webFailures + 1;
        // 有委託在等回應時先不結束，下次再看
        if (this.webSeen && this.webFailures >= WEB_LOST_FAILURES && !this.dispatcher.busy) {
            this.log.warn('webLost');
            this.options.onWebLost?.();
            return;
        }
        const reachable = this.webFailures < WEB_FAILURES;
        if (reachable === this.webReachable) return;
        this.webReachable = reachable;
        this.log.warn('webReachable', { reachable });
        // 還沒讀到環境時不通知核心；第一次讀到 /info 時會一併帶入
        if (this.info) this.host.step({ type: 'gates', now: this.clock.now(), gates: this.gates() });
    }

    private bookPrices(code: string): { book: 'bid' | 'ask'; price: number }[] | null {
        const leaves = Object.values(this.host.engine.plans).filter(p => p.status === 'armed').flatMap(p => p.rule.all).filter(l => l.contract.code === code);
        if (leaves.some(l => l.kind === 'bookRatio')) return null;
        return leaves.flatMap(l => (l.kind === 'bookLevel' || l.kind === 'bookDrop' ? [{ book: l.params.book, price: l.params.price }] : []));
    }

    // ───────── 每秒 ─────────

    private every(key: string, ms: number, now: number): boolean {
        if (now < (this.due.get(key) ?? 0)) return false;
        this.due.set(key, now + ms);
        return true;
    }

    private tick(): void {
        const now = this.clock.now();
        // 安全模式只供查看：停止行情與對帳，HTTP 照常
        if (!this.host.writable) { this.feed.stop(); return; }
        if (now - this.lastTickAt > SLEEP_JUMP_MS) this.feed.slept(this.lastTickAt);
        this.lastTickAt = now;
        const watched = this.core.watched(this.host.state);
        for (const contract of watched) this.syncSession(contract);
        this.host.step({ type: 'clock', now });
        const unclosed = watched.filter(c => this.facts.closeMissing(c.code));
        if (unclosed.length && this.every('closes', CLOSE_RETRY_MS, now)) void this.facts.refreshQuotes(unclosed).catch(() => undefined);
        this.maybeRefresh(now);
        if (this.every('contracts', INFO_REFRESH_MS, now)) for (const c of watched) void this.loadContract(c, false);
        const { minutes, dow } = taipei(now);
        const session = dow >= 1 && dow <= 5 && minutes >= 8 * 60 + 30 && minutes < 14 * 60;
        if (session && this.relevantAccounts().length && this.every('portfolio', PORTFOLIO_MS, now)) void this.refreshPortfolio();
        if (this.every('accounts', ACCOUNTS_MS, now)) void this.refreshAccounts().catch(() => undefined);
        if (this.every('rotate', ROTATE_CHECK_MS, now)) this.host.maybeRotate();
    }

    /** 合約資料；第一次另外讀快照，讓還沒有推播的商品也有報價 */
    async loadContract(contract: ContractRef, quote = true): Promise<void> {
        try {
            await this.facts.ensureInfo(contract);
            if (quote && !this.facts.quote(contract.code)) await this.facts.refreshQuotes([contract]);
        } catch {
            this.log.warn('contractUnavailable', { code: contract.code });
        }
        if (!this.stopped) this.syncSession(contract);
    }

    private syncSession(contract: ContractRef): void {
        const info = this.facts.session(contract, this.host.engine);
        if (!info) return;
        const text = JSON.stringify(info);
        if (this.sessions.get(contract.code) === text) return;
        this.sessions.set(contract.code, text);
        this.host.step({ type: 'session', now: this.clock.now(), contract, info });
    }

    /** 盤中一定要有當日合約資料才會判斷；盤外讀不到是正常的 */
    hasSession(contract: ContractRef): boolean {
        return !inWatchHours(this.clock.now()) || this.facts.session(contract, this.host.engine) !== null;
    }

    /** 新啟用的條件：核心可能還沒有這個商品的時段資料，下次一定要再送一次 */
    resendSession(contract: ContractRef): void {
        this.sessions.delete(contract.code);
        this.syncSession(contract);
    }

    // ───────── 委託與庫存 ─────────

    /** 條件單、還可能有變化的委託、未釋放的保留帳與使用者正在查詢的帳戶 */
    private relevantAccounts(): string[] {
        const { plans, reservations, intents } = this.host.engine;
        const now = this.clock.now();
        const today = taipei(now).date;
        const keys = new Set<string>();
        for (const p of Object.values(plans)) if (LIVE_PLAN.has(p.status)) keys.add(p.account.key);
        for (const r of Object.values(reservations)) if (!r.released) keys.add(r.position.accountKey);
        for (const i of Object.values(intents)) {
            const open = i.dispatch === 'accepted' ? !i.progress.terminal : i.dispatch === 'unknown' || i.dispatch === 'dispatchStarted';
            // 判定沒有送出的，當天仍可能出現在券商的清單
            const mayAppear = i.dispatch === 'closedNotSent' ? (i.watchTagUntil ?? 0) >= now
                : (i.dispatch === 'notSent' || i.dispatch === 'refused') && i.dispatchedAt !== null && taipei(i.dispatchedAt).date === today;
            if (open || mayAppear) keys.add(i.position.accountKey);
        }
        for (const p of this.requested.values()) keys.add(p.accountKey);
        return [...keys].filter(key => this.accounts.get(key)?.account_type === 'S');
    }

    private interestedPositions(): PositionKey[] {
        const { plans, reservations } = this.host.engine;
        return [
            ...Object.values(plans).filter(p => LIVE_PLAN.has(p.status)).map(positionOf),
            ...Object.values(reservations).filter(r => !r.released).map(r => r.position),
            ...this.requested.values(),
        ];
    }

    private async readOrders(refresh: boolean): Promise<OrderRow[]> {
        const instanceId = this.instanceId;
        if (!instanceId) throw new Error('instance');
        const startedAt = this.clock.now();
        const keys = this.relevantAccounts();
        const lists = await Promise.all(keys.map(key => this.client.trades(this.accounts.get(key)!, refresh)));
        // trade_id 只在同一個 instance 內有效
        if (this.stopped || this.instanceId !== instanceId) throw new Error('instance');
        const now = this.clock.now();
        const mapped = lists.map((trades, i) => mapTrades(trades, keys[i]!, instanceId, now));
        const rows = mapped.flatMap(m => m.rows);
        const { intents } = this.host.engine;
        for (const report of mapped.flatMap(m => m.refused)) {
            if (Object.values(intents).some(i => i.tag === report.tag && !i.progress.terminal && i.dispatch !== 'refused')) {
                this.host.step({ type: 'orderReport', now, report });
            }
        }
        const last = this.lastOrders;
        const newer = last?.instanceId === instanceId && last.startedAt > startedAt ? last : null;
        if (newer) {
            // 只有向券商更新的那份看得到的委託也要算：較晚的那份可能來自 sidecar 還沒更新的快取
            const idOf = ({ accountKey, code, side, ref }: OrderRow) => [accountKey, code, side, ref.orderDate, ref.ordno ?? ref.seqno ?? ref.tradeId ?? ''].join('|');
            const known = new Set(newer.rows.map(idOf));
            newer.rows = [...newer.rows, ...rows.filter(r => !known.has(idOf(r)))];
        } else this.lastOrders = { instanceId, startedAt, rows };
        if (keys.length) this.host.step({ type: 'orderList', now, instanceId, refreshed: refresh, rows });
        // 向券商更新的那次可能很久才回：對帳仍要用它，但同一筆委託以較晚開始的那份為準
        if (newer) this.host.step({ type: 'orderList', now, instanceId, refreshed: false, rows: newer.rows });
        return newer?.rows ?? rows;
    }

    private async readPositions(): Promise<PositionSnapshot[]> {
        const env = this.env;
        if (!env) throw new Error('env');
        const startedAt = this.clock.now();
        const keys = this.relevantAccounts();
        if (keys.length) this.positionsAt = startedAt;
        const lists = await Promise.all(keys.map(key => this.client.positions(this.accounts.get(key)!)));
        if (this.stopped || this.env !== env) throw new Error('env');
        const last = this.lastPositions;
        // 較晚開始的那次已經先回來
        if (last?.env === env && last.startedAt > startedAt && keys.every(key => last.rows.has(key))) return this.applyPositions(env, last.startedAt, last.rows, last.slow);
        const slow = this.clock.now() - startedAt > POSITIONS_SLOW_MS;
        const rows = new Map(keys.map((key, i) => [key, lists[i]!]));
        this.lastPositions = { env, startedAt, rows, slow };
        return this.applyPositions(env, startedAt, rows, slow);
    }

    private applyPositions(env: Env, startedAt: number, rows: Map<string, StockPosition[]>, slow: boolean): PositionSnapshot[] {
        const now = this.clock.now();
        const interested = this.interestedPositions();
        const snapshots = [...rows].flatMap(([key, list]) => {
            const mapped = mapPositions(list, key, env, interested, startedAt, now);
            if (mapped.unreadable.length && this.every(`unreadable|${key}`, ROTATE_CHECK_MS, now)) this.log.warn('positionUnreadable', { codes: mapped.unreadable.join(',') });
            return mapped.snapshots;
        }).filter(s => !(slow && this.dealtSince(s.position, startedAt)) && this.believable(s, startedAt));
        for (const [id, at] of this.dealtAt) if (at + ZERO_RECHECK_MS < startedAt) this.dealtAt.delete(id);
        if (snapshots.length) this.host.step({ type: 'positions', now, snapshots });
        return snapshots;
    }

    /** 讀了很久而且途中有成交：不知道內容是成交前還是成交後，沿用上一份並扣除成交，等下一次讀取 */
    private dealtSince({ accountKey, code, env, cond, exitSide }: PositionKey, startedAt: number): boolean {
        return this.held.has(keyOf({ env, accountKey, code, cond, exitSide }))
            && (['Buy', 'Sell'] as const).some(side => (this.dealtAt.get(`${accountKey}|${code}|${side}`) ?? -Infinity) >= startedAt);
    }

    /** 上一份大於 0、這次突然是 0 而且沒有成交回報：可能只是短暫漏列，再讀一次仍是 0 才相信 */
    private believable({ position, quantity }: PositionSnapshot, startedAt: number): boolean {
        const id = keyOf(position);
        // 較早開始、較晚回來的：不可蓋掉較新的內容，也不可取消待確認
        if (startedAt < (this.seenAt.get(id) ?? -Infinity)) return false;
        this.seenAt.set(id, startedAt);
        const before = this.held.get(id) ?? 0;
        if (quantity === 0 && before > 0) {
            const first = this.doubtful.get(id);
            const dealt = this.dealtAt.has(`${position.accountKey}|${position.code}|${position.exitSide}`);
            if (!dealt && (first === undefined || startedAt - first < ZERO_RECHECK_MS)) {
                if (first === undefined) {
                    this.doubtful.set(id, startedAt);
                    this.log.warn('positionVanished', { code: position.code });
                    this.later(ZERO_RECHECK_MS, () => { void this.refreshPositions(); });
                }
                return false;
            }
        }
        this.doubtful.delete(id);
        this.held.set(id, quantity);
        return true;
    }

    /** 不急的庫存更新：與上次讀取至少間隔 POSITIONS_GAP_MS，期間的需求合併成一次 */
    private refreshPositions(): Promise<void> {
        const wait = this.positionsAt + POSITIONS_GAP_MS - this.clock.now();
        if (wait <= 0) return this.positionReads.request().then(() => undefined, () => undefined);
        this.positionsLater ??= sleep(this.clock, wait).then(() => {
            this.positionsLater = null;
            // 等待期間可能剛好又讀過
            return this.stopped ? undefined : this.refreshPositions();
        });
        return this.positionsLater;
    }

    /** 查詢用的庫存：剛讀過而且之後沒有成交就沿用 */
    private async recentPositions(): Promise<PositionSnapshot[]> {
        const last = this.lastPositions;
        const now = this.clock.now();
        // 還沒讀過的帳戶不必等
        if (!last || last.env !== this.env || !this.relevantAccounts().every(key => last.rows.has(key))) return this.positionReads.request();
        if (now - last.startedAt < POSITIONS_GAP_MS && !this.dealtAt.size) {
            return this.applyPositions(last.env, last.startedAt, last.rows, last.slow);
        }
        if (now - this.positionsAt < POSITIONS_GAP_MS) await sleep(this.clock, this.positionsAt + POSITIONS_GAP_MS - now);
        return this.positionReads.request();
    }

    /** 最多等 ms；時間到就不等，讀取仍會繼續，讀到後照樣併入狀態 */
    private within<T>(ms: number, work: Promise<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            const cancel = this.clock.after(ms, () => reject(new Error('timeout')));
            work.then(value => { cancel(); resolve(value); }, (error: unknown) => { cancel(); reject(error); });
        });
    }

    /**
     * 讀這些部位的庫存與委託；讀不到為 null。exact：一定在呼叫之後才開始讀（出場送單前）。
     * holdings 為 false（只有進場）：用不到庫存，不讀也不等
     */
    async portfolioFor(positions: PositionKey[], { exact = false, holdings = true } = {}): Promise<{ orders: OrderRow[] | null; ordersFailedAt: number; positions: PositionSnapshot[] | null }> {
        let ordersFailedAt = -Infinity;
        const added = positions.map(p => { const id = randomUUID(); this.requested.set(id, p); return id; });
        try {
            const read = async () => {
                const first = await (exact ? this.positionReads.request() : this.recentPositions());
                if (!positions.some(p => this.doubtful.has(keyOf(p)))) return first;
                await sleep(this.clock, ZERO_RECHECK_MS);
                return this.positionReads.request();
            };
            const wait = exact ? EXIT_POSITIONS_WAIT_MS : QUERY_POSITIONS_WAIT_MS;
            const [orders, held] = await Promise.allSettled([this.orderReads.request().catch((error: unknown) => { ordersFailedAt = this.clock.now(); throw error; }), holdings ? this.within(wait, read()) : []]);
            return {
                orders: orders.status === 'fulfilled' ? orders.value : null,
                ordersFailedAt,
                positions: held.status === 'fulfilled' ? held.value : null,
            };
        } finally {
            for (const id of added) this.requested.delete(id);
        }
    }

    async refreshPortfolio(): Promise<void> {
        void this.subscribeReports();
        await Promise.allSettled([this.orderReads.request(), this.refreshPositions()]);
    }

    private refreshOrders(): void {
        void this.subscribeReports();
        void this.orderReads.request().catch(() => undefined);
    }

    /** 委託回報要先訂閱帳戶；沒有頁面開著時只有引擎會做。同一個 sidecar 程序每帳戶一次 */
    async subscribeReports(): Promise<void> {
        for (const key of this.relevantAccounts()) {
            if (this.reportSubscribed.has(key)) continue;
            this.reportSubscribed.add(key);
            try {
                await this.client.subscribeTrade(this.accounts.get(key)!);
            } catch {
                this.reportSubscribed.delete(key);
            }
        }
    }

    private orderEvent(raw: string): void {
        const instanceId = this.instanceId;
        if (!instanceId) return;
        const report = mapOrderEvent(raw, instanceId, this.clock.now());
        if (report) this.host.step({ type: 'orderReport', now: this.clock.now(), report });
        if (!this.relevantAccounts().length) return;
        // 刪單與改量的數量不在回報型別裡，以委託清單補上；一陣密集的回報只讀一次。只有成交會改變庫存
        if (this.every('reports', REPORT_SETTLE_MS, this.clock.now())) this.later(REPORT_SETTLE_MS, () => this.refreshOrders());
        if (report?.kind !== 'deal') return;
        const deal = dealOf(raw);
        if (deal) this.dealtAt.set(`${report.accountKey}|${deal.code}|${deal.side}`, this.clock.now());
        if (this.every('fills', FILL_SETTLE_MS, this.clock.now())) this.later(FILL_SETTLE_MS * 2, () => { void this.refreshPositions(); });
    }

    // ───────── effects ─────────

    private execute(effects: NonJournalEffect[]): void {
        for (const effect of effects) {
            switch (effect.type) {
                case 'prepare': void this.prepare(effect.planId, effect.attempt); break;
                case 'dispatch': this.dispatcher.dispatch(effect.intentKeys, effect.priority); break;
                case 'cancelOrder': this.dispatcher.cancel(effect.cancelKey); break;
                case 'reconcile': this.later(REPORT_SETTLE_MS, () => { void this.orderReads.request().catch(() => undefined); }); break;
                case 'watch': this.syncWatched(); break;
            }
        }
    }

    syncWatched(): void {
        const watched = this.core.watched(this.host.state);
        for (const c of watched) if (!this.sessions.has(c.code)) void this.loadContract(c);
        this.feed.setWatched(watched);
    }

    /** 條件成立或使用者確認後：先讀完資料，再同步呼叫核心產生 intent */
    async prepare(planId: string, attempt: number): Promise<void> {
        const key = `${planId}#${attempt}`;
        if (this.preparing.has(key)) return;
        const mine = Symbol(key);
        this.preparing.set(key, mine);
        try {
            const plan = this.host.engine.plans[planId];
            if (!plan) return;
            // 核心要求再試一次時不要連續重讀
            await sleep(this.clock, (this.preparedAt.get(key) ?? -Infinity) + PREPARE_RETRY_MS - this.clock.now());
            if (this.stopped) return;
            this.preparedAt.set(key, this.clock.now());
            this.log.info('prepare', { plan: planId, attempt });
            const exit = plan.action.intent === 'exit';
            const [portfolio] = await Promise.all([
                this.portfolioFor([positionOf(plan)], { exact: exit, holdings: exit }),
                this.facts.ensureInfo(plan.contract).catch(() => undefined),
                this.quoteFor(plan),
                this.refreshInfo(),
            ]);
            // 其他讀取可能比 /info 久得多：核心已不接受時才等重讀，其餘不耽擱停損
            const infoAge = () => this.clock.now() - (this.info?.startedAt ?? -Infinity);
            // 剛剛才讀失敗就不再等一次，用手上最近的清單
            const listedAt = Math.max(portfolio.ordersFailedAt, this.lastOrders?.instanceId === this.instanceId ? this.lastOrders.startedAt : -Infinity);
            await Promise.all([
                !this.stopped && infoAge() > INFO_FRESH_MS ? this.refreshInfo() : undefined,
                // 等庫存的期間可能有新的賣單
                !this.stopped && exit && this.clock.now() - listedAt > REPORT_SETTLE_MS ? this.orderReads.request().catch(() => undefined) : undefined,
            ]);
            if (!this.stopped && infoAge() > INFO_FRESH_MS) await sleep(this.clock, PREPARE_RETRY_MS);
            if (this.stopped || !this.host.writable) return;
            const contract = this.facts.facts(plan.contract, this.host.engine);
            if (!contract) { this.log.warn('prepareNoContract', { plan: planId }); return; }
            // 等待期間可能又讀到較新的清單：一律用最新的，不可拿較舊的蓋掉
            const orders = portfolio.orders && this.lastOrders?.instanceId === this.instanceId ? this.lastOrders.rows : null;
            const facts: PrepareFacts = {
                now: this.clock.now(), gates: this.gates(), limits: this.config.limits, contract,
                orders, positions: portfolio.positions, tags: this.newTags(5),
                positionDoubtful: this.doubtful.has(keyOf(positionOf(plan))),
                confirmed: this.offers.get(planId) ?? null,
            };
            this.offers.delete(planId);
            const result = this.core.prepare(this.host.state, planId, facts);
            // /info 仍過期或出場讀不到庫存時，核心會要求再 prepare 一次
            this.preparing.delete(key);
            if (!this.host.apply(result, facts.now)) return;
            this.dispatcher.dispatch(result.intentKeys, plan.action.intent);
        } finally {
            // 重試可能已經開始，不可清掉它的標記
            if (this.preparing.get(key) === mine) this.preparing.delete(key);
            if (!this.preparing.has(key)) this.preparedAt.delete(key);
        }
    }

    /** 沒有報價，或限價以買賣價計算而斷線後還沒有新的五檔：先讀快照 */
    private async quoteFor(plan: Plan): Promise<void> {
        const q = this.facts.quote(plan.contract.code);
        const { price } = plan.action;
        const base = price.kind === 'limitOffset' ? price.base : null;
        if (q && !((base === 'bid1' || base === 'ask1') && q[base] === null)) return;
        await Promise.race([this.facts.refreshQuotes([plan.contract]).catch(() => undefined), sleep(this.clock, PREPARE_QUOTE_MS)]);
    }

    /** 使用者已確認：核心會要求 prepare，送出時帶著這份報價 */
    confirm(offer: ConfirmOffer): boolean {
        this.offers.set(offer.planId, offer);
        return this.host.step({ type: 'command', now: this.clock.now(), command: { op: 'confirm', planId: offer.planId } });
    }

    /** 等確認後的 prepare 做完，讓回應反映結果；最久 ms。回傳是否做完 */
    async prepared(planId: string, ms: number): Promise<boolean> {
        for (const until = this.clock.now() + ms; !this.stopped && this.clock.now() < until;) {
            if (![...this.preparing.keys()].some(key => key.startsWith(`${planId}#`))) return true;
            await sleep(this.clock, 50);
        }
        return false;
    }

    private newTags(count: number): string[] {
        const used = new Set([...Object.values(this.host.engine.intents).map(i => i.tag), ...this.issuedTags]);
        const out: string[] = [];
        while (out.length < count) {
            const tag = `c${(randomBytes(4).readUInt32BE() % 36 ** 5).toString(36).padStart(5, '0')}`;
            if (used.has(tag)) continue;
            used.add(tag);
            this.issuedTags.add(tag);
            out.push(tag);
        }
        return out;
    }

    // ───────── 結果與對帳 ─────────

    private settled(intent: SendIntent, outcome: DispatchOutcome): void {
        if (outcome.status === 'shadow') return;
        // 等回應期間 sidecar 可能換了程序
        void this.refreshInfo();
        if (outcome.status === 'accepted' || outcome.status === 'unknown') {
            this.later(REPORT_SETTLE_MS, () => this.refreshOrders());
        }
        if (outcome.status === 'unknown') this.log.warn('unknownOutcome', { intent: intent.key });
    }

    /** 已終結或收盤後仍掛著，但不知道成交多少的委託 */
    private unaccounted(now: number, offHours: boolean): SendIntent[] {
        const { intents, plans } = this.host.engine;
        return Object.values(intents).filter(i => {
            const { filled, cancelled, terminal, terminalKind, reserved } = i.progress;
            if (i.dispatch !== 'accepted' || filled + cancelled >= i.order.quantity) return false;
            if (!terminal) return offHours && !reserved && now >= instantOf(taipeiDate(i.preparedAt), ORDERS_OVER);
            const plan = plans[i.planId];
            if (plan?.status !== 'needsConfirm') return false;
            return terminalKind === 'cancelled' || (offHours && terminalKind === 'expired' && plan.reason === 'unknownOutcome');
        });
    }

    /** 不明的委託：送出後 15、60 秒，之後每 5 分鐘向券商對帳一次。不可擋住出場單 */
    private maybeRefresh(now: number): void {
        const today = taipei(now);
        const unknown = Object.values(this.host.engine.intents)
            .filter(i => i.dispatch === 'unknown' && i.dispatchedAt !== null && taipei(i.dispatchedAt).date === today.date);
        for (const key of this.refreshSteps.keys()) if (!unknown.some(i => i.key === key)) this.refreshSteps.delete(key);
        const dueAt = (i: SendIntent) => {
            const step = this.refreshSteps.get(i.key) ?? 0;
            const offset = REFRESH_STEPS_MS[step] ?? REFRESH_STEPS_MS.at(-1)! + (step - REFRESH_STEPS_MS.length + 1) * REFRESH_EVERY_MS;
            return i.dispatchedAt! + offset;
        };
        const weekend = today.dow === 0 || today.dow === 6;
        const offHours = weekend || today.minutes >= ORDERS_OVER || today.minutes < PRE_OPEN;
        const open = this.unaccounted(now, offHours);
        for (const key of this.closing.keys()) if (!open.some(i => i.key === key)) this.closing.delete(key);
        for (const i of open) if (!this.closing.has(i.key)) this.closing.set(i.key, { at: offHours ? now : now + CANCEL_GRACE_MS, tries: 0 });
        const closing = [...this.closing.values()].filter(c => c.at <= now && c.tries < CLOSING_TRIES);
        const allowed = offHours || today.minutes < REFRESH_UNTIL;
        if (!closing.length && !unknown.some(i => dueAt(i) <= now)) return;
        if (!allowed || this.refreshing || this.exitPending()) return;
        for (const c of closing) Object.assign(c, { at: now + CLOSING_EVERY_MS, tries: c.tries + 1 });
        for (const i of unknown) while (dueAt(i) <= now) this.refreshSteps.set(i.key, (this.refreshSteps.get(i.key) ?? 0) + 1);
        this.refreshing = true;
        this.log.info('reconcileRefresh', { intents: unknown.length + closing.length });
        void this.readOrders(true)
            .catch(() => this.log.warn('reconcileFailed'))
            .finally(() => { this.refreshing = false; });
    }
    private refreshing = false;

    private exitPending(): boolean {
        if (this.dispatcher.busy) return true;
        return [...this.preparing.keys()].some(key => this.host.engine.plans[key.slice(0, key.lastIndexOf('#'))]?.action.intent === 'exit');
    }

    // ───────── 刪單 ─────────

    /** 使用者刪除引擎送出的委託；核心已有進行中的刪單時不會重複送。回傳是否有刪單在處理 */
    requestCancel(intentKey: IntentKey): 'ok' | 'rejected' | 'notSaved' {
        if (!this.command({ op: 'cancelOrder', intentKey })) return 'notSaved';
        const active = Object.values(this.host.engine.cancels).some(c => c.intentKey === intentKey && c.status !== 'refused' && c.status !== 'notSent');
        return active ? 'ok' : 'rejected';
    }

    // ───────── 指令 ─────────

    command(command: Extract<CoreInput, { type: 'command' }>['command']): boolean {
        return this.host.step({ type: 'command', now: this.clock.now(), command });
    }

    pauseAll(reason: ReasonCode): boolean {
        return this.command({ op: 'pauseAll', reason });
    }
}
