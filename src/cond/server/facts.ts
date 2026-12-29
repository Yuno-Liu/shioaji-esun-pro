// src/cond/server/facts.ts — fork：合約、參考價、交易時段與最新報價。

import type { Snapshot } from '../../lib/types/market';
import type { ContractFacts } from '../core/contract';
import type { ContractRef, EngineState, SessionInfo } from '../core/model';
import { stockTradingDay, taipei, taipeiTimestamp, type Clock } from './clock';
import type { MappedEvent } from './market-map';
import type { SidecarClient, StockInfo } from './sidecar-client';

const OPEN = 9 * 60;
const AUCTION = 13 * 60 + 25;
const CLOSE = 13 * 60 + 30;
/** 合約日期還不是今天時，這麼久再讀一次 */
const STALE_RETRY_MS = 60_000;
/** 暫緩收盤最晚約 13:33 成交：這之後讀到的快照才算當日收盤 */
const CLOSE_KNOWN = 13 * 60 + 35;
const INFO_MAX_AGE_MS = 30 * 60_000;

/** bookAt：買賣價最近一次由五檔更新或因斷線清掉的時間，早於它發出的快照不可蓋掉買賣價 */
interface Quote { last: number | null; bid1: number | null; ask1: number | null; at: number; bookAt: number }

const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
/** YYYY-MM-DD；其他格式視為不知道，參考價與漲跌停就不採用 */
const infoDay = (info: StockInfo): string | null => (/^\d{4}-\d{2}-\d{2}$/.test(info.update_date) ? info.update_date : null);

export function stockPhase(now: number): SessionInfo['phase'] {
    const { minutes, dow } = taipei(now);
    if (dow === 0 || dow === 6 || minutes < OPEN || minutes >= CLOSE) return 'closed';
    return minutes >= AUCTION ? 'closingAuction' : 'continuous';
}

export class FactsStore {
    private readonly infos = new Map<string, { info: StockInfo; fetchedAt: number }>();
    private readonly quotes = new Map<string, Quote>();
    /** 商品 → 最近一次看到真實成交的日期 */
    private readonly traded = new Map<string, string>();
    /** 商品 → 收盤後讀到的當日收盤 */
    private readonly closes = new Map<string, { date: string; price: number }>();
    /** 帶暫停旗標的商品，成交與五檔分開記：其中一種沒有旗標不代表已解除 */
    private readonly suspended = { trade: new Set<string>(), book: new Set<string>() };

    constructor(private readonly client: SidecarClient, private readonly clock: Clock) {}

    noteEvent({ event, suspended }: MappedEvent): void {
        const now = this.clock.now();
        const q = this.quotes.get(event.code) ?? { last: null, bid1: null, ask1: null, at: 0, bookAt: 0 };
        if (event.type !== 'index') {
            const flagged = this.suspended[event.type];
            if (suspended) flagged.add(event.code); else flagged.delete(event.code);
        }
        if (event.type === 'trade') {
            if (event.simulated || suspended) return;
            q.last = event.close;
            this.traded.set(event.code, taipei(event.at).date);
        } else if (event.type === 'index') {
            q.last = event.close;
        } else {
            if (event.simulated || suspended) return;
            q.bid1 = event.bids.find(l => l.price > 0)?.price ?? null;
            q.ask1 = event.asks.find(l => l.price > 0)?.price ?? null;
            q.bookAt = now;
        }
        q.at = now;
        this.quotes.set(event.code, q);
    }

    /** 商品檔有變動（每日維護、合約事件）：下次使用時重讀 */
    invalidate(): void {
        for (const entry of this.infos.values()) entry.fetchedAt = 0;
    }

    private stale(code: string): boolean {
        const known = this.infos.get(code);
        if (!known) return true;
        const age = this.clock.now() - known.fetchedAt;
        return age > (infoDay(known.info) === stockTradingDay(this.clock.now()) ? INFO_MAX_AGE_MS : STALE_RETRY_MS);
    }

    async ensureInfo(contract: Pick<ContractRef, 'code' | 'securityType'>): Promise<StockInfo> {
        if (this.stale(contract.code)) {
            const info = await this.client.contractInfo(contract.code, contract.securityType);
            this.infos.set(contract.code, { info, fetchedAt: this.clock.now() });
        }
        return this.infos.get(contract.code)!.info;
    }

    /** 以快照補上還沒有即時行情的商品，並確認今天是否已有成交 */
    async refreshQuotes(contracts: ContractRef[]): Promise<void> {
        if (!contracts.length) return;
        const askedAt = this.clock.now();
        for (const s of await this.client.snapshots(contracts)) this.noteSnapshot(s, askedAt);
    }

    /** 行情中斷：買賣價可能已經不同，等新的五檔或快照。null 為全部商品 */
    dropBook(code: string | null): void {
        for (const [c, q] of this.quotes) if (code === null || c === code) Object.assign(q, { bid1: null, ask1: null, bookAt: this.clock.now() });
    }

    /** 已收盤，但還沒讀到當日收盤。週末不是交易日，記了會比週五晚，下週一前會被當成對不上 */
    closeMissing(code: string): boolean {
        const { date, minutes, dow } = taipei(this.clock.now());
        return dow >= 1 && dow <= 5 && minutes >= CLOSE_KNOWN && this.closes.get(code)?.date !== date;
    }

    private noteSnapshot(s: Snapshot, askedAt: number): void {
        const now = this.clock.now();
        const asked = taipei(askedAt);
        const close = positive(s.close);
        if (close !== null && asked.dow >= 1 && asked.dow <= 5 && asked.minutes >= CLOSE_KNOWN) this.closes.set(s.code, { date: asked.date, price: close });
        const at = taipeiTimestamp(s.datetime?.slice(0, 10), s.datetime?.slice(11));
        const today = at !== null && taipei(at).date === taipei(now).date;
        // 開盤前的快照還是前一天的，或是試撮
        if (today && taipei(at).minutes >= OPEN && s.total_volume > 0) this.traded.set(s.code, taipei(at).date);
        const q = this.quotes.get(s.code);
        const book = q && q.bookAt > askedAt ? { bid1: q.bid1, ask1: q.ask1 } : { bid1: positive(s.buy_price), ask1: positive(s.sell_price) };
        this.quotes.set(s.code, { last: positive(s.close), ...book, at: now, bookAt: q?.bookAt ?? 0 });
    }

    quote(code: string): Quote | undefined { return this.quotes.get(code); }

    /** 沒有讀過合約時回 null */
    session(contract: ContractRef, engine: EngineState): SessionInfo | null {
        const known = this.infos.get(contract.code)?.info;
        if (!known) return null;
        const now = this.clock.now();
        const tradingDay = stockTradingDay(now);
        const current = infoDay(known) === tradingDay;
        const reference = current ? positive(known.reference) : null;
        return {
            tradingDay,
            reference,
            limitUp: current ? positive(known.limit_up) : null,
            limitDown: current ? positive(known.limit_down) : null,
            referenceCheck: this.referenceCheck(contract.code, reference, tradingDay, engine),
            tradedToday: this.traded.get(contract.code) === taipei(now).date,
            close: this.closes.get(contract.code) ?? null,
            phase: stockPhase(now),
            suspended: this.suspended.trade.has(contract.code) || this.suspended.book.has(contract.code) ? true : known.trading_suspended ?? null,
        };
    }

    private referenceCheck(code: string, reference: number | null, tradingDay: string, engine: EngineState): SessionInfo['referenceCheck'] {
        if (reference === null) return 'unknown';
        const closes = Object.values(engine.plans).filter(p => p.contract.code === code && p.lastClose).map(p => p.lastClose!);
        const latest = closes.sort((a, b) => a.date.localeCompare(b.date)).at(-1);
        if (!latest) return 'unknown';
        // 今天的收盤已記錄：目前參考價仍屬於今天，不能拿來比較
        if (latest.date >= tradingDay) return 'ok';
        return latest.price === reference ? 'ok' : 'changed';
    }

    facts(contract: ContractRef, engine: EngineState): ContractFacts | null {
        const session = this.session(contract, engine);
        const info = this.infos.get(contract.code)?.info;
        if (!session || !info) return null;
        const q = this.quotes.get(contract.code);
        return {
            contract, session,
            last: q?.last ?? null, bid1: q?.bid1 ?? null, ask1: q?.ask1 ?? null,
            dayTrade: info.day_trade === 'Yes' ? true : info.day_trade ? false : null,
        };
    }
}
