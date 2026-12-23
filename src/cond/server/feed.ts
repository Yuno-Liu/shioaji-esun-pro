// src/cond/server/feed.ts — fork：行情連線、訂閱核對與缺口（docs/fork/conditional-orders.md §6）。
//
// 規則：
// - 訂閱清單回「不知道」時，不當成沒有訂閱，也不據此補訂。
// - 重新訂閱後，要在清單看到它、收到它的事件，或清單仍然不知道，才結束缺口；
//   只有「訂閱成功」的回應不算，否則訂閱一直被丟掉時缺口會反覆開關。
// - 清單一直讀不到、又很久沒有任何行情時，不能再當成有訂閱：開啟缺口，並重新訂閱（重複訂閱沒有副作用）。
// - 缺口結束後讀一次快照，補上缺口中的最後成交；否則缺口中穿價又沒有新成交時，會一直等下去。
// - 慢太多的成交不用來觸發，改以快照證明目前價。
// - 全域缺口（重啟、維護、睡眠、斷線）結束時，還沒恢復的商品改以自己的訂閱缺口接續。

import {
    FEED_VERIFY_MS, GAP_PRIORITY,
    type BookLevel, type ContractRef, type CoreInput, type FeedGap, type FeedHealth, type GapKind, type Tri,
} from '../core/model';
import { inStockSession, inWatchHours } from '../core/time';
import { sleep, taipei, taipeiTimestamp, type Clock } from './clock';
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
/** 訂閱狀態不知道，又這麼久沒有任何行情 */
export const SILENT_MS = 45_000;
/** 成交比本機慢超過這麼久（扣掉時鐘偏差）就是過時的 */
export const LATE_TRADE_MS = 10_000;
/** 缺口結束後稍等再讀快照：核心只採用缺口結束之後才到的資料 */
const PRICE_DELAY_MS = 50;
/** 補判用的快照至少隔這麼久讀一次 */
const PRICE_GAP_MS = 1_000;
/** 同一種警告最多多久記一次 */
const LOG_EVERY_MS = 60_000;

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
    /** 最近一筆交給核心的真實成交 */
    trade: { at: number; close: number; total: number } | null;
    lastEventAt: number;
    unknownSince: number | null;
    /** 訂閱狀態不知道而且很久沒有行情；要收到行情或在清單看到才解除 */
    silent: boolean;
    /** 要以這個時間之後的快照證明目前價 */
    needPrice: number | null;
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
    /** 這個時間點行情完整、沒有任何缺口 */
    onGood(at: number): void;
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
    private proving = false;
    private provedAt = -Infinity;
    private priceTimer = false;
    private readonly loggedAt = new Map<string, number>();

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
                contract, gapFrom: null, bookAt: 0, bid: null, ask: null, trade: null, lastEventAt: 0, unknownSince: null, silent: false, needPrice: null,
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

    /** 連線正常而且沒有全域缺口 */
    /** 這檔的行情訂閱正常，沒有未結束的缺口 */
    covers(code: string): boolean { return this.entries.get(code)?.gapFrom === null; }

    get watching(): boolean { return !this.stopped && this.live && this.gaps.size === 0; }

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
        if (entry.gapFrom === null || entry.silent || [...entry.channels.values()].some(s => s.needed || s.pendingSince !== null)) return;
        const from = entry.gapFrom;
        const now = this.deps.clock.now();
        entry.gapFrom = null;
        this.deps.log.info('gapClosed', { kind: 'subscription', code: entry.contract.code, ms: now - from });
        this.deps.step({ type: 'gapClosed', now, contract: entry.contract, gap: { kind: 'subscription', from, to: now } });
        this.askPrice([entry], true);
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
        this.askPrice(this.entries.values(), true);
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
            onFailed: event => this.messageFailed(event),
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

    /** 處理失敗的事件略過；記下種類，同一種每分鐘最多一次 */
    private messageFailed(event: string): void {
        if (this.logDue(event)) this.deps.log.warn('streamMessageFailed', { kind: event.slice(0, 40) });
    }

    private logDue(key: string): boolean {
        const now = this.deps.clock.now();
        if (now - (this.loggedAt.get(key) ?? -Infinity) < LOG_EVERY_MS) return false;
        this.loggedAt.set(key, now);
        return true;
    }

    private message({ event, data }: SseMessage): void {
        if (event === 'heartbeat') { this.retryDelay = 1_000; return; }
        if (event === 'order_event') { this.deps.onOrderEvent(data); return; }
        if (event === 'contract_event') { this.deps.onContractsChanged(); return; }
        const mapped = mapMarketEvent(event, data);
        const entry = mapped && this.entryFor(mapped.event.code);
        if (!mapped || !entry) return;
        const now = this.deps.clock.now();
        entry.lastEventAt = now;
        entry.silent = false;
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
        const ev = mapped.event;
        let late = false;
        if (ev.type !== 'index') {
            // 偏差取最近幾筆中最小的：時鐘固定偏差時很快就會跟上，只有突然變慢的才算過時
            late = ev.type === 'trade' && !ev.simulated && now - ev.at - (this.clockSkewMs() ?? 0) > LATE_TRADE_MS;
            this.skew.push(now - ev.at);
            if (this.skew.length > SKEW_SAMPLES) this.skew.shift();
        }
        if (late) {
            if (this.logDue(`late|${ev.code}`)) this.deps.log.warn('lateTrade', { code: ev.code, ms: now - ev.at });
            this.askPrice([entry]);
            return;
        }
        if (ev.type === 'trade' && !ev.simulated && !mapped.suspended) {
            entry.trade = { at: ev.at, close: ev.close, total: ev.totalVolume };
            // 與缺口結束同一毫秒到的，核心不會採用
            if (entry.needPrice !== null && now > entry.needPrice) entry.needPrice = null;
        }
        this.deps.beforeMarket(mapped);
        if (mapped.suspended) return;
        this.deps.step({ type: 'market', now, event: ev });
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
            if ([...this.entries.values()].every(e => e.gapFrom === null && e.needPrice === null)) this.deps.onGood(startedAt);
        }
        await this.provePrices();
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
            if ([...entry.channels.values()].every(s => s.subscribed === 'true')) entry.silent = false;
            this.checkSilence(entry, startedAt);
            this.closeEntryGap(entry);
        }
    }

    /** 清單可讀、訂閱還在的冷門股不會走到這裡：它的狀態是 true */
    private checkSilence(entry: Entry, now: number): void {
        const unknown = [...entry.channels.values()].some(s => !s.needed && s.subscribed === 'unknown');
        if (!unknown || !this.watching || !inStockSession(now)) { entry.unknownSince = null; return; }
        entry.unknownSince ??= now;
        if (now - Math.max(entry.unknownSince, entry.lastEventAt) <= SILENT_MS) return;
        if (!entry.silent) this.deps.log.warn('subscriptionSilent', { code: entry.contract.code });
        entry.silent = true;
        this.openEntryGap(entry, entry.lastEventAt || entry.unknownSince);
        entry.unknownSince = now;
        for (const s of entry.channels.values()) Object.assign(s, { needed: true, pendingSince: null });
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

    /** afterGap：只接受現在之後才讀的快照。過時的成交不必：它發生在十秒前，正在讀的快照已包含 */
    private askPrice(entries: Iterable<Entry>, afterGap = false): void {
        const { clock } = this.deps;
        const now = clock.now();
        for (const e of entries) if (e.contract.securityType !== 'IND' && (afterGap || e.needPrice === null)) e.needPrice = now;
        this.schedulePrices();
    }

    private schedulePrices(): void {
        if (this.priceTimer) return;
        this.priceTimer = true;
        const { clock } = this.deps;
        clock.after(Math.max(PRICE_DELAY_MS, this.provedAt + PRICE_GAP_MS - clock.now()), () => { this.priceTimer = false; void this.provePrices(); });
    }

    /** 以快照的最新成交價與總量當成一筆成交交給核心；沒有比手上的新，就代表之後沒有成交 */
    private async provePrices(): Promise<void> {
        const { client, clock, log } = this.deps;
        const askedAt = clock.now();
        if (this.proving || !this.watching) return;
        const due = [...this.entries.values()].filter(e => e.needPrice !== null && e.needPrice < askedAt && e.gapFrom === null);
        if (!due.length) return;
        // 盤外沒有錯過成交
        if (!inWatchHours(askedAt)) { for (const e of due) e.needPrice = null; return; }
        this.proving = true;
        this.provedAt = askedAt;
        let stale = false;
        try {
            const today = taipei(askedAt).date;
            for (const s of await client.snapshots(due.map(e => e.contract))) {
                const e = this.entries.get(s.code);
                // 期間收到新的成交，或又有新的缺口
                if (!e || e.needPrice === null || e.needPrice >= askedAt || e.gapFrom !== null || !this.watching) continue;
                const at = taipeiTimestamp(s.datetime?.slice(0, 10), s.datetime?.slice(11));
                if (at === null || taipei(at).date !== today || !inWatchHours(at) || !(s.total_volume > 0) || !(s.close > 0)) { e.needPrice = null; continue; }
                const known = e.trade && taipei(e.trade.at).date === today ? e.trade : null;
                // 快照比手上的還舊：隔一會再讀
                if (known && s.total_volume < known.total) { stale = true; continue; }
                const same = known?.total === s.total_volume;
                const event = {
                    type: 'trade' as const, code: s.code, at: Math.max(at, known?.at ?? 0), close: same ? known!.close : s.close, volume: 0, totalVolume: s.total_volume,
                    high: s.high, low: s.low, avgPrice: s.average_price ?? 0, tickSide: 'unknown' as const, simulated: false,
                };
                e.needPrice = null;
                e.trade = { at: event.at, close: event.close, total: event.totalVolume };
                this.deps.beforeMarket({ event, channel: 'Tick', suspended: false });
                this.deps.step({ type: 'market', now: clock.now(), event });
            }
        } catch {
            log.warn('priceUnproven', { count: due.length });
        } finally {
            this.proving = false;
            // 快照太舊，或讀取期間又有新的需求：立即重排。讀不到的等下一次核對
            if (!this.stopped && (stale || [...this.entries.values()].some(e => e.needPrice !== null && e.needPrice >= askedAt))) this.schedulePrices();
        }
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
        // 盤外沒有條件要判斷，也沒有會變動的五檔
        const quiet = !inStockSession(clock.now()) ? [] : ok.filter(e => clock.now() - e.bookAt >= BOOK_QUIET_MS && this.deps.bookPrices(e.contract.code)?.length !== 0);
        const matched = new Set<string>();
        const askedAt = clock.now();
        if (quiet.length) {
            try {
                for (const s of await client.snapshots(quiet.map(e => e.contract))) {
                    const e = this.entries.get(s.code);
                    if (e && same(e.bid, s.buy_price, s.buy_volume) && same(e.ask, s.sell_price, s.sell_volume)) matched.add(s.code);
                }
            } catch { /* 沒有快照就不能證明，維持未核對 */ }
        }
        if (this.stopped || !this.live) return;
        for (const e of ok) {
            if (this.entries.get(e.contract.code) !== e || e.gapFrom !== null) continue;
            const bookFresh = matched.has(e.contract.code);
            // 快照只證明開始查詢那一刻
            step({ type: 'feedVerified', now: bookFresh ? askedAt : clock.now(), contract: e.contract, bookFresh, bookConfirmed: bookFresh && this.provable(e) });
        }
    }
}

const same = (level: BookLevel | null, price: number, volume: number): boolean =>
    level === null ? !(price > 0) : level.price === price && level.volume === volume;
