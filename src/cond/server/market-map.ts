// src/cond/server/market-map.ts — fork：SSE 行情正規化成 MarketEvent。
//
// 欄位以 src/lib/stream.ts 與 src/lib/types/market.ts 為準：tick 與五檔的價格是字串，
// 指數（quote_idx）是 PascalCase。零股（intraday_odd）是另一個市場，不進引擎。

import type { SseBidAsk, SseTick } from '../../lib/types/market';
import type { BookLevel, MarketEvent } from '../core/model';
import { taipeiTimestamp } from './clock';

export interface MappedEvent {
    event: MarketEvent;
    channel: 'Tick' | 'BidAsk' | 'Quote';
    /** 官方文件有、但前端型別沒有的欄位；true 時不可用來判斷 */
    suspended: boolean;
}

const num = (v: unknown): number => {
    if (typeof v === 'number') return v;
    return typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
};
const flag = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

function levels(prices: unknown, volumes: unknown): BookLevel[] | null {
    if (!Array.isArray(prices) || !Array.isArray(volumes) || prices.length !== volumes.length) return null;
    const out: BookLevel[] = [];
    for (let i = 0; i < prices.length; i++) {
        const price = num(prices[i]);
        const volume = num(volumes[i]);
        if (!Number.isFinite(price) || !Number.isFinite(volume) || price < 0 || volume < 0) return null;
        // 價格與量都是 0 是空的檔位；價格 0 而有量是市價委託，保留
        if (price > 0 || volume > 0) out.push({ price, volume });
    }
    return out;
}

/** 看不懂或缺少必要欄位時回 null，不猜 */
export function mapMarketEvent(name: string, raw: string): MappedEvent | null {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    if (name === 'tick_stk' || name === 'tick_fop') return mapTick(parsed as Partial<SseTick>);
    if (name === 'bidask_stk' || name === 'bidask_fop') return mapBook(parsed as Partial<SseBidAsk>);
    return name === 'quote_idx' ? mapIndex(parsed as Record<string, unknown>) : null;
}

function mapTick(t: Partial<SseTick> & { suspend?: unknown }): MappedEvent | null {
    const at = taipeiTimestamp(t.date, t.time);
    if (!t.code || at === null || flag(t.intraday_odd)) return null;
    const close = num(t.close);
    const [volume, totalVolume, high, low] = [num(t.volume), num(t.total_volume), num(t.high), num(t.low)];
    if (![close, volume, totalVolume, high, low].every(Number.isFinite) || close <= 0) return null;
    const avg = num(t.avg_price);
    return {
        channel: 'Tick',
        suspended: flag(t.suspend),
        event: {
            type: 'trade', code: t.code, at, close, volume, totalVolume, high, low,
            avgPrice: Number.isFinite(avg) ? avg : 0,
            tickSide: t.tick_type === 1 ? 'outer' : t.tick_type === 2 ? 'inner' : 'unknown',
            simulated: flag(t.simtrade),
        },
    };
}

function mapBook(b: Partial<SseBidAsk> & { suspend?: unknown }): MappedEvent | null {
    const at = taipeiTimestamp(b.date, b.time);
    if (!b.code || at === null || flag(b.intraday_odd)) return null;
    const bids = levels(b.bid_price, b.bid_volume);
    const asks = levels(b.ask_price, b.ask_volume);
    if (!bids || !asks) return null;
    return { channel: 'BidAsk', suspended: flag(b.suspend), event: { type: 'book', code: b.code, at, bids, asks, simulated: flag(b.simtrade) } };
}

function mapIndex(q: Record<string, unknown>): MappedEvent | null {
    const pick = (...names: string[]) => names.map(n => q[n]).find(v => v !== undefined);
    const code = pick('Code', 'code');
    const close = num(pick('Close', 'close'));
    const at = taipeiTimestamp(pick('Date', 'date') as string | undefined, pick('Time', 'time') as string | undefined);
    if (typeof code !== 'string' || !code || at === null || !Number.isFinite(close) || close <= 0) return null;
    return { channel: 'Quote', suspended: false, event: { type: 'index', code, at, close } };
}
