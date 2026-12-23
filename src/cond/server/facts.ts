// src/cond/server/facts.ts — fork：合約、參考價、交易時段與最新報價。

import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import type { ContractFacts } from '../core/contract';
import type { ContractRef, EngineState, SessionInfo } from '../core/model';
import { stockTradingDay, taipei, taipeiTimestamp, type Clock } from './clock';
import type { MappedEvent } from './market-map';
import type { SidecarClient } from './sidecar-client';

const OPEN = 9 * 60;
const AUCTION = 13 * 60 + 25;
const CLOSE = 13 * 60 + 30;
/** 合約日期還不是今天時，這麼久再讀一次 */
const STALE_RETRY_MS = 60_000;
const INFO_MAX_AGE_MS = 30 * 60_000;

interface Quote { last: number | null; bid1: number | null; ask1: number | null; at: number }

const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const infoDay = (info: ContractInfo): string => String(info.update_date ?? '').slice(0, 10).replaceAll('/', '-');

export function stockPhase(now: number): SessionInfo['phase'] {
    const { minutes, dow } = taipei(now);
    if (dow === 0 || dow === 6 || minutes < OPEN || minutes >= CLOSE) return 'closed';
    return minutes >= AUCTION ? 'closingAuction' : 'continuous';
}

export class FactsStore {
    private readonly infos = new Map<string, { info: ContractInfo; fetchedAt: number }>();
    private readonly quotes = new Map<string, Quote>();
    /** 商品 → 最近一次看到真實成交的日期 */
    private readonly traded = new Map<string, string>();
    private readonly suspended = new Set<string>();

    constructor(private readonly client: SidecarClient, private readonly clock: Clock) {}

    noteEvent({ event, suspended }: MappedEvent): void {
        const now = this.clock.now();
        const q = this.quotes.get(event.code) ?? { last: null, bid1: null, ask1: null, at: 0 };
        if (event.type === 'trade') {
            if (suspended) this.suspended.add(event.code); else this.suspended.delete(event.code);
            if (event.simulated || suspended) return;
            q.last = event.close;
            this.traded.set(event.code, taipei(event.at).date);
        } else if (event.type === 'index') {
            q.last = event.close;
        } else {
            if (event.simulated) return;
            q.bid1 = event.bids.find(l => l.price > 0)?.price ?? null;
            q.ask1 = event.asks.find(l => l.price > 0)?.price ?? null;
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

    async ensureInfo(contract: Pick<ContractRef, 'code' | 'securityType'>): Promise<ContractInfo> {
        if (this.stale(contract.code)) {
            const info = await this.client.contractInfo(contract.code, contract.securityType);
            this.infos.set(contract.code, { info, fetchedAt: this.clock.now() });
        }
        return this.infos.get(contract.code)!.info;
    }

    /** 以快照補上還沒有即時行情的商品，並確認今天是否已有成交 */
    async refreshQuotes(contracts: ContractRef[]): Promise<void> {
        if (!contracts.length) return;
        for (const s of await this.client.snapshots(contracts)) this.noteSnapshot(s);
    }

    private noteSnapshot(s: Snapshot): void {
        const now = this.clock.now();
        const at = taipeiTimestamp(s.datetime?.slice(0, 10), s.datetime?.slice(11));
        const today = at !== null && taipei(at).date === taipei(now).date;
        // 開盤前的快照還是前一天的，或是試撮
        if (today && taipei(at).minutes >= OPEN && s.total_volume > 0) this.traded.set(s.code, taipei(at).date);
        this.quotes.set(s.code, { last: positive(s.close), bid1: positive(s.buy_price), ask1: positive(s.sell_price), at: now });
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
        // SessionInfo 沒有暫停交易的欄位：以收盤表示，核心就不會判斷與送單
        const halted = known.trading_suspended === true || this.suspended.has(contract.code);
        return {
            tradingDay,
            reference,
            limitUp: current ? positive(known.limit_up) : null,
            limitDown: current ? positive(known.limit_down) : null,
            referenceCheck: this.referenceCheck(contract.code, reference, tradingDay, engine),
            tradedToday: this.traded.get(contract.code) === taipei(now).date,
            phase: halted ? 'closed' : stockPhase(now),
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
