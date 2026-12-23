// src/cond/server/feed.ts — fork：行情連線、訂閱核對與缺口（docs/fork/conditional-orders.md §6）。
//
// 規則：
// - 訂閱清單回「不知道」時，不當成沒有訂閱，也不據此補訂。
// - 重新訂閱後，要在清單看到它、收到它的事件，或清單仍然不知道，才結束缺口；
//   只有「訂閱成功」的回應不算，否則訂閱一直被丟掉時缺口會反覆開關。
// - 全域缺口（重啟、維護、睡眠、斷線）結束時，還沒恢復的商品改以自己的訂閱缺口接續。

import {
    FEED_VERIFY_MS, GAP_PRIORITY,
    type BookLevel, type ContractRef, type CoreInput, type FeedGap, type FeedHealth, type GapKind, type Tri,
} from '../core/model';
import { sleep, type Clock } from './clock';
import type { Logger } from './logger';
import { mapMarketEvent, type MappedEvent } from './market-map';
import type { Channel, SidecarClient, SidecarInfo, SubscriptionList } from './sidecar-client';
import type { SseMessage } from './sse';

export const STREAM_SILENT_MS = 75_000;
const RETRY_MAX_MS = 15_000;
/** 官方上限 50 筆／5 秒，留餘量 */
const SUBSCRIBE_BATCH = 40;
const SUBSCRIBE_WINDOW_MS = 5_000;
const CONFIRM_DELAY_MS = 500;
/** 五檔這麼久沒有推送才用快照核對 */
const BOOK_QUIET_MS = 3_000;
const SKEW_SAMPLES = 20;
const FAILURES_TO_REPORT = 3;

interface ChannelState {
    subscribed: Tri;
    /** 需要送出訂閱 */
    needed: boolean;
    /** 已送出訂閱、等待確認；值為送出時間 */
    pendingSince: number | null;
    failures: number;
    lastEventAt: number | null;
    lastVerifiedAt: number | null;
}
interface Entry {
    contract: ContractRef;
    channels: Map<Channel, ChannelState>;
    gapFrom: number | null;
    bookAt: number;
    bid: BookLevel | null;
    ask: BookLevel | null;
}

export interface FeedDeps {
    client: SidecarClient;
    clock: Clock;
    log: Logger;
    step(input: CoreInput): void;
    onInfo(info: SidecarInfo, startedAt: number): void;
    /** 在交給核心之前呼叫，讓交易時段資料先更新 */
    beforeMarket(mapped: MappedEvent): void;
    onOrderEvent(raw: string): void;
    onContractsChanged(): void;
    onGapClosed(): void;
    /** 監看中的五檔條件看哪些價位；沒有回空陣列，需要全部五檔回 null */
    bookPrices(code: string): { book: 'bid' | 'ask'; price: number }[] | null;
}

const channelsOf = (c: ContractRef): Channel[] => (c.securityType === 'IND' ? ['Quote'] : ['Tick', 'BidAsk']);
const bestLevel = (levels: BookLevel[]): BookLevel | null => levels.find(l => l.price > 0) ?? null;

export class Feed {
    private readonly entries = new Map<string, Entry>();
    /** 曾經監看過的商品；核心還留著當時的報價 */
    private readonly seen = new Set<string>();
    private readonly gaps = new Map<GapKind, number>();
    private skew: number[] = [];
    private closeStream: (() => void) | null = null;
    private live = false;
    private lastActivity: number;
    private retryDelay = 1_000;
    private cancelRetry: (() => void) | null = null;
    private cancelPoll: (() => void) | null = null;
    private polling = false;
    private pollAgain = false;
    private lastGoodAt: number;
    private lastMaintenance: string | null = null;
    private sentInWindow = 0;
    private windowStart = 0;
    private stopped = true;

    constructor(private readonly deps: FeedDeps, restartFrom: number | null) {
        this.lastActivity = deps.clock.now();
        this.lastGoodAt = restartFrom ?? this.lastActivity;
        // 核心的 recover() 已開啟 restart 缺口，這裡只負責在恢復後結束它
        this.gaps.set('restart', this.lastGoodAt);
    }

    start(): void {
        this.stopped = false;
        this.connect();
        this.cancelPoll = this.deps.clock.every(FEED_VERIFY_MS, () => { void this.poll(); });
        void this.poll();
    }

    stop(): void {
        this.stopped = true;
        this.live = false;
        this.cancelPoll?.();
        this.cancelRetry?.();
        this.closeStream?.();
        this.closeStream = null;
    }

    // ───────── 監看清單 ─────────

    setWatched(contracts: ContractRef[]): void {
        const wanted = new Map(contracts.map(c => [c.code, c]));
        for (const code of this.entries.keys()) if (!wanted.has(code)) this.entries.delete(code);
        const fresh = new Set<string>();
        for (const [code, contract] of wanted) {
            if (this.entries.has(code)) continue;
            fresh.add(code);
            this.entries.set(code, {
                contract, gapFrom: null, bookAt: 0, bid: null, ask: null,
                channels: new Map(channelsOf(contract).map(ch => [ch, {
                    subscribed: 'unknown', needed: true, pendingSince: null, failures: 0, lastEventAt: null, lastVerifiedAt: null,
                }])),
            });
        }
        for (const code of fresh) {
            // 停止監看期間沒有收行情：當成缺口，核心才不會拿當時的舊報價判斷新條件
            if (this.seen.has(code)) this.openEntryGap(this.entries.get(code)!, this.deps.clock.now());
            this.seen.add(code);
        }
        if (fresh.size && !this.stopped) void this.poll();
    }

    watches(code: string): boolean {
        for (const e of this.entries.values()) if (e.contract.code === code || e.contract.targetCode === code) return true;
        return false;
    }

    health(): FeedHealth[] {
        const global = [...this.gaps].sort((a, b) => GAP_PRIORITY[a[0]] - GAP_PRIORITY[b[0]])[0];
        return [...this.entries.values()].flatMap(entry => [...entry.channels].map(([channel, s]) => {
            const gap: FeedGap | null = global ? { kind: global[0], from: global[1], to: null }
                : entry.gapFrom !== null ? { kind: 'subscription', from: entry.gapFrom, to: null } : null;
            return { contract: entry.contract, channel, subscribed: s.subscribed, lastEventAt: s.lastEventAt, lastVerifiedAt: s.lastVerifiedAt, gap };
        }));
    }

    /** 本機時間減行情時間；取最近幾筆中最小的，排除單筆延遲。沒有資料時為 null */
    clockSkewMs(): number | null {
        return this.skew.length ? this.skew.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)) : null;
    }

    // ───────── 缺口 ─────────

    openGap(kind: GapKind, from: number): void {
        if (this.gaps.has(kind)) return;
        this.gaps.set(kind, from);
        this.deps.log.warn('gapOpened', { kind, from });
        this.deps.step({ type: 'gapOpened', now: this.deps.clock.now(), contract: null, gap: { kind, from, to: null } });
    }

    private openEntryGap(entry: Entry, from: number): void {
        if (entry.gapFrom !== null) return;
        entry.gapFrom = from;
        this.deps.log.warn('gapOpened', { kind: 'subscription', code: entry.contract.code, from });
        this.deps.step({ type: 'gapOpened', now: this.deps.clock.now(), contract: entry.contract, gap: { kind: 'subscription', from, to: null } });
    }

    private closeEntryGap(entry: Entry): void {
        if (entry.gapFrom === null || [...entry.channels.values()].some(s => s.needed || s.pendingSince !== null)) return;
        const from = entry.gapFrom;
        const now = this.deps.clock.now();
        entry.gapFrom = null;
        this.deps.log.info('gapClosed', { kind: 'subscription', code: entry.contract.code, ms: now - from });
        this.deps.step({ type: 'gapClosed', now, contract: entry.contract, gap: { kind: 'subscription', from, to: now } });
        this.deps.onGapClosed();
    }

    private closeGlobalGaps(): void {
        if (!this.gaps.size) return;
        const now = this.deps.clock.now();
        const earliest = Math.min(...this.gaps.values());
        for (const entry of this.entries.values()) {
            if ([...entry.channels.values()].some(s => s.needed || s.pendingSince !== null)) this.openEntryGap(entry, earliest);
        }
        for (const [kind, from] of [...this.gaps]) {
            this.gaps.delete(kind);
            this.deps.log.info('gapClosed', { kind, ms: now - from });
            this.deps.step({ type: 'gapClosed', now, contract: null, gap: { kind, from, to: now } });
        }
        this.deps.onGapClosed();
    }

    /** sidecar 換了程序或做完每日維護：訂閱一定不在了，不等清單就全部重訂 */
    private subscriptionsLost(kind: 'instance' | 'maintenance'): void {
        this.openGap(kind, this.lastGoodAt);
        for (const entry of this.entries.values()) {
            for (const s of entry.channels.values()) Object.assign(s, { subscribed: 'unknown', needed: true, pendingSince: null });
        }
    }

    instanceChanged(): void {
        this.subscriptionsLost('instance');
        void this.poll();
    }

    slept(from: number): void {
        this.openGap('sleep', from);
        void this.poll();
    }

    // ───────── SSE ─────────

    private connect(): void {
        if (this.stopped) return;
        this.cancelRetry = null;
        this.closeStream = this.deps.client.openStream({
            onOpen: () => {
                this.live = true;
                this.lastActivity = this.deps.clock.now();
                void this.poll();
            },
            onActivity: () => { this.lastActivity = this.deps.clock.now(); },
            onMessage: message => this.message(message),
            onClose: () => this.disconnected('closed'),
        });
    }

    private disconnected(reason: string): void {
        if (this.stopped) return;
        this.live = false;
        this.closeStream?.();
        this.closeStream = null;
        this.deps.log.warn('streamDown', { reason });
        this.openGap('stream', this.lastActivity);
        this.cancelRetry?.();
        this.cancelRetry = this.deps.clock.after(this.retryDelay, () => this.connect());
        this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    }

    private message({ event, data }: SseMessage): void {
        if (event === 'heartbeat') { this.retryDelay = 1_000; return; }
        if (event === 'order_event') { this.deps.onOrderEvent(data); return; }
        if (event === 'contract_event') { this.deps.onContractsChanged(); return; }
        const mapped = mapMarketEvent(event, data);
        const entry = mapped && this.entryFor(mapped.event.code);
        if (!mapped || !entry) return;
        const now = this.deps.clock.now();
        const state = entry.channels.get(mapped.channel);
        if (state) {
            state.lastEventAt = now;
            // needed：剛判定訂閱已不在，這筆是之前送出的，不能當證據
            if (!state.needed) {
                state.lastVerifiedAt = now;
                Object.assign(state, { subscribed: 'true', pendingSince: null, failures: 0 });
                this.closeEntryGap(entry);
            }
        }
        if (mapped.event.type === 'book') {
            entry.bookAt = now;
            entry.bid = bestLevel(mapped.event.bids);
            entry.ask = bestLevel(mapped.event.asks);
        }
        if (mapped.event.type !== 'index') {
            this.skew.push(now - mapped.event.at);
            if (this.skew.length > SKEW_SAMPLES) this.skew.shift();
        }
        this.deps.beforeMarket(mapped);
        if (mapped.suspended) return;
        this.deps.step({ type: 'market', now, event: mapped.event });
    }

    private entryFor(code: string): Entry | undefined {
        const direct = this.entries.get(code);
        if (direct) return direct;
        for (const e of this.entries.values()) if (e.contract.targetCode === code) return e;
        return undefined;
    }

    // ───────── 核對 ─────────

    async poll(): Promise<void> {
        if (this.stopped) return;
        if (this.polling) { this.pollAgain = true; return; }
        this.polling = true;
        try {
            do {
                this.pollAgain = false;
                await this.pollOnce();
            } while (this.pollAgain && !this.stopped);
        } finally {
            this.polling = false;
        }
    }

    private async pollOnce(): Promise<void> {
        const { client, clock } = this.deps;
        if (this.live && clock.now() - this.lastActivity > STREAM_SILENT_MS) this.disconnected('silent');
        const startedAt = clock.now();
        const [info, health, list] = await Promise.allSettled([
            client.info(),
            client.health(),
            this.entries.size ? client.subscriptions() : Promise.resolve(null),
        ]);
        if (this.stopped) return;
        if (info.status === 'fulfilled') this.deps.onInfo(info.value, startedAt);
        let recovering = false;
        if (health.status === 'fulfilled') {
            recovering = health.value.recovering;
            const at = health.value.lastMaintenance;
            if (at !== null && this.lastMaintenance !== null && at !== this.lastMaintenance) this.subscriptionsLost('maintenance');
            if (at !== null) this.lastMaintenance = at;
            if (recovering) this.openGap('maintenance', this.lastGoodAt);
        }
        this.compare(list.status === 'fulfilled' ? list.value : null, startedAt);
        const resubscribed = await this.subscribeNeeded();
        if (this.stopped) return;
        if (this.live && info.status === 'fulfilled' && info.value.instanceId !== null && health.status === 'fulfilled' && !recovering) {
            this.closeGlobalGaps();
            this.lastGoodAt = startedAt;
        }
        await this.reportVerified();
        // 補訂後馬上再核對一次，不等下一個五秒
        if (resubscribed) clock.after(CONFIRM_DELAY_MS, () => { void this.poll(); });
    }

    private compare(list: SubscriptionList | null, startedAt: number): void {
        for (const entry of this.entries.values()) {
            for (const [channel, s] of entry.channels) {
                if (s.needed) continue;
                // 清單查詢比訂閱早開始，看不到是正常的
                if (s.pendingSince !== null && s.pendingSince >= startedAt) continue;
                const { code, targetCode } = entry.contract;
                const listed = list?.has(targetCode === null ? [code] : [code, targetCode], channel) ?? 'unknown';
                if (listed === 'unknown') {
                    // 不知道：不補訂。訂閱請求本身已成功，沒有相反的證據就不再等
                    if (s.pendingSince !== null) s.pendingSince = null;
                    s.subscribed = 'unknown';
                } else if (listed === 'true') {
                    Object.assign(s, { subscribed: 'true', pendingSince: null, failures: 0, lastVerifiedAt: startedAt });
                } else {
                    if (s.pendingSince !== null) s.failures += 1;
                    this.openEntryGap(entry, s.lastVerifiedAt ?? s.pendingSince ?? startedAt);
                    Object.assign(s, { subscribed: 'false', needed: true, pendingSince: null });
                    if (s.failures === FAILURES_TO_REPORT) this.deps.log.warn('subscribeLost', { code: entry.contract.code, channel });
                }
            }
            this.closeEntryGap(entry);
        }
    }

    private async subscribeNeeded(): Promise<boolean> {
        const { client, clock, log } = this.deps;
        /** 有第一次補訂的：值得馬上再核對。反覆失敗的等下一個五秒，避免密集重試 */
        let sent = false;
        for (const entry of [...this.entries.values()]) {
            for (const [channel, s] of entry.channels) {
                if (!s.needed || this.entries.get(entry.contract.code) !== entry) continue;
                await this.pace();
                if (this.stopped) return sent;
                const at = clock.now();
                try {
                    await client.subscribe(entry.contract, channel);
                    if (s.subscribed !== 'true') Object.assign(s, { subscribed: 'unknown', pendingSince: at });
                    s.needed = false;
                    if (s.failures === 0) sent = true;
                } catch {
                    s.failures += 1;
                    this.openEntryGap(entry, s.lastVerifiedAt ?? at);
                    if (s.failures === FAILURES_TO_REPORT) log.warn('subscribeFailed', { code: entry.contract.code, channel });
                }
            }
        }
        return sent;
    }

    private async pace(): Promise<void> {
        const { clock } = this.deps;
        if (clock.now() - this.windowStart >= SUBSCRIBE_WINDOW_MS) { this.windowStart = clock.now(); this.sentInWindow = 0; }
        if (this.sentInWindow >= SUBSCRIBE_BATCH) {
            await sleep(clock, this.windowStart + SUBSCRIBE_WINDOW_MS - clock.now());
            this.windowStart = clock.now();
            this.sentInWindow = 0;
        }
        this.sentInWindow += 1;
    }

    /**
     * 快照只有最佳一檔：只能證明最佳價位的量，以及更好的價位沒有掛單。
     * 有任何條件要看其他價位或五檔總量時，不可宣稱已確認。
     */
    private provable(e: Entry): boolean {
        const prices = this.deps.bookPrices(e.contract.code);
        return !!prices?.length && prices.every(({ book, price }) => {
            const best = book === 'bid' ? e.bid : e.ask;
            return best !== null && (book === 'bid' ? price >= best.price : price <= best.price);
        });
    }

    /** 訂閱確實存在的商品；五檔久沒變動時另外以快照證明沒有過時 */
    private async reportVerified(): Promise<void> {
        const { client, clock, step } = this.deps;
        if (!this.live || this.gaps.size) return;
        const ok = [...this.entries.values()].filter(e => e.gapFrom === null && [...e.channels.values()].every(s => s.subscribed === 'true'));
        const quiet = ok.filter(e => clock.now() - e.bookAt >= BOOK_QUIET_MS && this.provable(e));
        const confirmed = new Set<string>();
        const askedAt = clock.now();
        if (quiet.length) {
            try {
                for (const s of await client.snapshots(quiet.map(e => e.contract))) {
                    const e = this.entries.get(s.code);
                    if (e && same(e.bid, s.buy_price, s.buy_volume) && same(e.ask, s.sell_price, s.sell_volume)) confirmed.add(s.code);
                }
            } catch { /* 沒有快照就不能證明，維持未核對 */ }
        }
        if (this.stopped || !this.live) return;
        for (const e of ok) {
            if (this.entries.get(e.contract.code) !== e || e.gapFrom !== null) continue;
            const bookConfirmed = confirmed.has(e.contract.code);
            // 快照只證明開始查詢那一刻
            step({ type: 'feedVerified', now: bookConfirmed ? askedAt : clock.now(), contract: e.contract, bookConfirmed });
        }
    }
}

const same = (level: BookLevel | null, price: number, volume: number): boolean =>
    level === null ? !(price > 0) : level.price === price && level.volume === volume;
