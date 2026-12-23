// src/cond/server/engine.ts — fork：把核心、行情、送單、對帳接起來。
//
// 核心由外部注入（main.ts），本檔不匯入核心實作。讀取一律先完成，再把結果同步交給核心。

import { randomBytes, randomUUID } from 'node:crypto';
import type { Core, PrepareFacts } from '../core/contract';
import type {
    ConfirmOffer, ContractRef, CoreInput, DispatchOutcome, Env, Gates, IntentKey, OrderRow, Plan, PositionKey, PositionSnapshot, ReasonCode, SendIntent,
} from '../core/model';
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
import type { Logger } from './logger';
import { mapOrderEvent, mapPositions, mapTrades } from './order-map';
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
}

const TICK_MS = 1_000;
const SLEEP_JUMP_MS = 15_000;
const WEB_POLL_MS = 5_000;
const WEB_FAILURES = 3;
const PORTFOLIO_MS = 30_000;
const INFO_REFRESH_MS = 10_000;
const ACCOUNTS_MS = 5 * 60_000;
const ROTATE_CHECK_MS = 60_000;
const REPORT_SETTLE_MS = 300;
/** 券商在成交後約 0.5 秒內可能還回舊庫存；核心要求晚於 1 秒 */
const FILL_SETTLE_MS = 1_300;
/** 送出結果不明後，向券商對帳的時間；之後每 5 分鐘 */
const REFRESH_STEPS_MS = [15_000, 60_000];
const REFRESH_EVERY_MS = 5 * 60_000;
/** 13:15 之後不啟動，避免對帳期間的停損被 sidecar 擋住 */
const REFRESH_UNTIL = 13 * 60 + 15;

export const LIVE_PLAN: ReadonlySet<Plan['status']> = new Set(['armed', 'paused', 'held', 'suspended', 'needsConfirm', 'firing']);

export const positionOf = (plan: Plan): PositionKey => ({
    env: plan.env, accountKey: plan.account.key, code: plan.contract.code, cond: plan.action.cond, exitSide: plan.action.side,
});

/** 同時間的多個需求共用一次讀取，但一定是在提出需求之後才開始的讀取 */
class SharedRead<T> {
    private running: Promise<T> | null = null;
    private next: Promise<T> | null = null;
    constructor(private readonly read: () => Promise<T>) {}

    request(): Promise<T> {
        if (!this.running) return this.begin();
        this.next ??= this.running.then(() => undefined, () => undefined).then(() => {
            this.next = null;
            return this.begin();
        });
        return this.next;
    }

    private begin(): Promise<T> {
        const current = this.read();
        this.running = current;
        const clear = () => { if (this.running === current) this.running = null; };
        current.then(clear, clear);
        return current;
    }
}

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
    private readonly timers: (() => void)[] = [];
    private stopped = false;
    private lastTickAt = 0;
    private readonly due = new Map<string, number>();
    private readonly sessions = new Map<string, string>();
    private readonly preparing = new Set<string>();
    private readonly offers = new Map<string, ConfirmOffer>();
    /** 使用者正在看或正要建立的部位，讀庫存時一併補 0 */
    private readonly requested = new Map<string, PositionKey>();
    private readonly issuedTags = new Set<string>();
    private readonly refreshSteps = new Map<IntentKey, number>();
    private readonly reportSubscribed = new Set<string>();
    private readonly orderReads = new SharedRead(() => this.readOrders(false));
    private readonly positionReads = new SharedRead(() => this.readPositions());
    private infoReading: Promise<void> | null = null;

    constructor(private readonly options: EngineOptions) {
        this.config = options.config;
        this.core = options.core;
        this.clock = options.clock;
        this.log = options.log;
        this.http = new HttpClient(options.clock);
        this.client = new SidecarClient(this.http, options.config.sidecarUrl, options.config.send);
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
        const writable = this.host.boot(randomUUID());
        this.feed = new Feed({
            client: this.client, clock, log,
            step: input => { this.host.step(input); },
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
            wantsBook: code => Object.values(this.host.engine.plans).some(p => p.status === 'armed'
                && p.rule.all.some(l => l.contract.code === code && (l.kind === 'bookLevel' || l.kind === 'bookDrop' || l.kind === 'bookRatio'))),
        }, this.host.lastRecordAt);
        this.dispatcher = new Dispatcher({
            core, host: this.host, client: this.client, facts: this.facts, clock, log, config, readyAt,
            gates: () => this.gates(),
            info: () => this.info,
            refreshInfo: () => this.refreshInfo(),
            account: key => this.accounts.get(key),
            scrub: text => this.accounts.scrub(text),
            onSettled: (intent, outcome) => this.settled(intent, outcome),
            onCancelSettled: () => this.later(REPORT_SETTLE_MS, () => { void this.refreshPortfolio(); }),
        });
        log.info('started', { epoch: this.lock.epoch, seq: this.host.rev, send: config.send, safeMode: !writable });
        if (!writable) return;
        this.host.onEffects = effects => this.execute(effects);
        this.closeInterruptedCancels();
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
                // 庫存讀不到時核心會改為先問，不必因此停止監看
                await Promise.all([this.orderReads.request(), this.positionReads.request().catch(() => undefined)]);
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
        void this.pollWeb();
        this.timers.push(this.clock.every(WEB_POLL_MS, () => { void this.pollWeb(); }));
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
        this.log.warn('instanceChanged');
        const live = Object.values(this.host.engine.plans).some(p => LIVE_PLAN.has(p.status));
        if (live && !this.host.engine.pausedAll.on) {
            this.host.step({ type: 'command', now: this.clock.now(), command: { op: 'pauseAll', reason: 'instanceChanged' } });
        }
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
        this.webFailures = ok ? 0 : this.webFailures + 1;
        const reachable = this.webFailures < WEB_FAILURES;
        if (reachable === this.webReachable) return;
        this.webReachable = reachable;
        this.log.warn('webReachable', { reachable });
        this.host.step({ type: 'gates', now: this.clock.now(), gates: this.gates() });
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
        this.confirmCancels();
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

    /** 新啟用的條件：核心可能還沒有這個商品的時段資料，下次一定要再送一次 */
    resendSession(contract: ContractRef): void {
        this.sessions.delete(contract.code);
        this.syncSession(contract);
    }

    // ───────── 委託與庫存 ─────────

    /** 條件單、未釋放的保留帳與使用者正在查詢的帳戶 */
    private relevantAccounts(): string[] {
        const { plans, reservations } = this.host.engine;
        const keys = new Set<string>();
        for (const p of Object.values(plans)) if (LIVE_PLAN.has(p.status)) keys.add(p.account.key);
        for (const r of Object.values(reservations)) if (!r.released) keys.add(r.position.accountKey);
        for (const p of this.requested.values()) keys.add(p.accountKey);
        return [...keys].filter(key => this.accounts.get(key)?.account_type === 'S');
    }

    private interestedPositions(): PositionKey[] {
        const { plans, reservations } = this.host.engine;
        return [
            ...Object.values(plans).filter(p => LIVE_PLAN.has(p.status) && p.action.intent === 'exit').map(positionOf),
            ...Object.values(reservations).filter(r => !r.released).map(r => r.position),
            ...this.requested.values(),
        ];
    }

    private async readOrders(refresh: boolean): Promise<OrderRow[]> {
        const instanceId = this.instanceId;
        if (!instanceId) throw new Error('instance');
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
        if (keys.length) this.host.step({ type: 'orderList', now, instanceId, refreshed: refresh, rows });
        return rows;
    }

    private async readPositions(): Promise<PositionSnapshot[]> {
        const env = this.env;
        if (!env) throw new Error('env');
        const startedAt = this.clock.now();
        const keys = this.relevantAccounts();
        const lists = await Promise.all(keys.map(key => this.client.positions(this.accounts.get(key)!)));
        if (this.stopped || this.env !== env) throw new Error('env');
        const now = this.clock.now();
        const interested = this.interestedPositions();
        const snapshots = lists.flatMap((rows, i) => mapPositions(rows, keys[i]!, env, interested, startedAt, now));
        if (snapshots.length) this.host.step({ type: 'positions', now, snapshots });
        return snapshots;
    }

    /** 查詢或建立條件用：確保這個部位的庫存與委託是剛讀的；讀不到為 null */
    async portfolioFor(positions: PositionKey[]): Promise<{ orders: OrderRow[] | null; positions: PositionSnapshot[] | null }> {
        const added = positions.map(p => { const id = randomUUID(); this.requested.set(id, p); return id; });
        try {
            const [orders, held] = await Promise.allSettled([this.orderReads.request(), this.positionReads.request()]);
            return {
                orders: orders.status === 'fulfilled' ? orders.value : null,
                positions: held.status === 'fulfilled' ? held.value : null,
            };
        } finally {
            for (const id of added) this.requested.delete(id);
        }
    }

    async refreshPortfolio(): Promise<void> {
        void this.subscribeReports();
        await Promise.allSettled([this.orderReads.request(), this.positionReads.request()]);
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
        // 刪單與改量的數量不在回報型別裡，以委託清單補上；一陣密集的回報只讀一次
        if (this.every('reports', REPORT_SETTLE_MS, this.clock.now())) this.later(REPORT_SETTLE_MS, () => { void this.refreshPortfolio(); });
        if (report?.kind === 'deal' && this.every('fills', FILL_SETTLE_MS, this.clock.now())) {
            this.later(FILL_SETTLE_MS * 2, () => { void this.positionReads.request().catch(() => undefined); });
        }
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
        this.preparing.add(key);
        try {
            const plan = this.host.engine.plans[planId];
            if (!plan) return;
            this.log.info('prepare', { plan: planId, attempt });
            const [portfolio] = await Promise.all([
                this.portfolioFor([positionOf(plan)]),
                this.facts.ensureInfo(plan.contract).catch(() => undefined),
                this.facts.quote(plan.contract.code) ? undefined : this.facts.refreshQuotes([plan.contract]).catch(() => undefined),
                this.refreshInfo(),
            ]);
            if (this.stopped || !this.host.writable) return;
            const contract = this.facts.facts(plan.contract, this.host.engine);
            if (!contract) { this.log.warn('prepareNoContract', { plan: planId }); return; }
            const facts: PrepareFacts = {
                now: this.clock.now(), gates: this.gates(), limits: this.config.limits, contract,
                orders: portfolio.orders, positions: portfolio.positions, tags: this.newTags(5),
                confirmed: this.offers.get(planId) ?? null,
            };
            this.offers.delete(planId);
            const result = this.core.prepare(this.host.state, planId, facts);
            if (!this.host.apply(result, facts.now)) return;
            this.dispatcher.dispatch(result.intentKeys, plan.action.intent);
        } finally {
            this.preparing.delete(key);
        }
    }

    /** 使用者已確認：核心會要求 prepare，送出時帶著這份報價 */
    confirm(offer: ConfirmOffer): boolean {
        this.offers.set(offer.planId, offer);
        return this.host.step({ type: 'command', now: this.clock.now(), command: { op: 'confirm', planId: offer.planId } });
    }

    /** 等確認後的 prepare 做完，讓回應反映結果；最久 ms */
    async prepared(planId: string, ms: number): Promise<void> {
        for (const until = this.clock.now() + ms; !this.stopped && this.clock.now() < until;) {
            if (![...this.preparing].some(key => key.startsWith(`${planId}#`))) return;
            await sleep(this.clock, 50);
        }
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
            this.later(REPORT_SETTLE_MS, () => { void this.refreshPortfolio(); });
        }
        if (outcome.status === 'unknown') this.log.warn('unknownOutcome', { intent: intent.key });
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
        if (!unknown.some(i => dueAt(i) <= now)) return;
        if (today.minutes >= REFRESH_UNTIL || this.refreshing || this.exitPending()) return;
        for (const i of unknown) while (dueAt(i) <= now) this.refreshSteps.set(i.key, (this.refreshSteps.get(i.key) ?? 0) + 1);
        this.refreshing = true;
        this.log.info('reconcileRefresh', { intents: unknown.length });
        void this.readOrders(true)
            .catch(() => this.log.warn('reconcileFailed'))
            .finally(() => { this.refreshing = false; });
    }
    private refreshing = false;

    private exitPending(): boolean {
        if (this.dispatcher.busy) return true;
        return [...this.preparing].some(key => this.host.engine.plans[key.slice(0, key.lastIndexOf('#'))]?.action.intent === 'exit');
    }

    // ───────── 刪單 ─────────

    /** 使用者刪除引擎送出的委託；已有刪單在處理時不重複送 */
    requestCancel(intent: SendIntent): boolean {
        const previous = Object.values(this.host.engine.cancels).filter(c => c.intentKey === intent.key);
        if (previous.some(c => ['prepared', 'dispatchStarted', 'accepted', 'confirmed'].includes(c.status))) return true;
        const key = `${intent.key}#c${previous.length + 1}`;
        const saved = this.host.record([{ t: 'cancel', cancel: { key, intentKey: intent.key, cause: 'user', status: 'prepared', at: this.clock.now() } }]);
        if (saved) this.dispatcher.cancel(key);
        return saved;
    }

    /** 委託終結後，刪單也有了結果 */
    private confirmCancels(): void {
        const { cancels, intents } = this.host.engine;
        const done = Object.values(cancels).filter(c => (c.status === 'accepted' || c.status === 'unknown') && intents[c.intentKey]?.progress.terminal);
        if (done.length) this.host.record(done.map(c => ({ t: 'cancel' as const, cancel: { ...c, status: 'confirmed' as const, at: this.clock.now() } })));
    }

    /** 重啟時停在中途的刪單：還沒開始的算沒送出，開始了的算不明 */
    private closeInterruptedCancels(): void {
        const open = Object.values(this.host.engine.cancels).filter(c => c.status === 'prepared' || c.status === 'dispatchStarted');
        if (!open.length) return;
        this.host.record(open.map(c => ({
            t: 'cancel' as const,
            cancel: { ...c, status: c.status === 'prepared' ? 'notSent' as const : 'unknown' as const, at: this.clock.now() },
        })));
    }

    // ───────── 指令 ─────────

    command(command: Extract<CoreInput, { type: 'command' }>['command']): boolean {
        return this.host.step({ type: 'command', now: this.clock.now(), command });
    }

    pauseAll(reason: ReasonCode): boolean {
        return this.command({ op: 'pauseAll', reason });
    }
}
