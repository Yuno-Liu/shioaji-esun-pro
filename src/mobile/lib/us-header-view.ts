// src/mobile/lib/us-header-view.ts — 美股交易頁報價摘要列的統計格與時間（純函式；美股交易頁 chunk）
//
// 主價、漲跌與延長時段沿用 usRowView（主價一律是一般盤價，不取 tick.close）。這裡補統計格：
// - 開、高、低：一般盤的值。tick 有一般盤開盤價時用 tick，否則用「同一個美東交易日」的快照補；快照比 tick 新
//   （時段界線重抓到新交易日、斷線後的舊 tick）時取快照；沒有 tick 時用快照（比照桌面 quote-board 的統計格補值）。
//   主行是前一交易日收盤（昨收：盤前、夜盤）或沒有主價時一律「—」——隔天盤前不可顯示前一天的開高低。
// - 量（股）：與開高低同一個來源的累計量；昨收時「—」。
// - 參考價：pickUsReference（交易日取統計格來源的那一天；這個交易日的快照 reference，其次是確定適用的合約檔參考價；都沒有且沒成交時顯示合約檔參考價並附收盤日）。
// - 時間：美東 HH:MM:SS（tick 的成交時間；用快照時是快照時間）。

import { pickUsReference } from '../../hooks/use-us-snapshot';
import type { ContractInfo } from '../../lib/types/contract';
import type { SseIndexQuote, SseTick } from '../../lib/types/market';
import type { UsSnapshot } from '../../lib/us/us-history';
import { nyDateTime } from '../../lib/us/us-quotes';
import { usTickTradeDate } from '../../lib/us/us-session-view';
import type { UsRowView } from './us-row-view';

export interface UsHeaderStats {
    open?: number;
    high?: number;
    low?: number;
    /** 累計量（股） */
    volume?: number;
    reference?: number;
    /** 參考價取自合約檔時的收盤日（提示用） */
    referenceDate: string | null;
    /** 美東 HH:MM:SS；不知道為 null */
    time: string | null;
    /** 統計格的來源 */
    source: 'tick' | 'snapshot' | 'none';
}

const pos = (v: number | string | null | undefined): number | undefined => {
    if (v === null || v === undefined || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * 指數的統計格：來源跟著主價（view.source：即時 quote_idx，沒有或快照較新時用快照，由 usIndexRowView 決定）；沒有成交量。
 * 參考價跟著報價走（view.ref），還沒有報價時用合約檔的。
 */
export function usIndexHeaderStats(
    contract: Partial<Pick<ContractInfo, 'reference'>>,
    index: SseIndexQuote | undefined,
    snap: UsSnapshot | null | undefined,
    view: Pick<UsRowView, 'high' | 'low' | 'ref' | 'source'>,
): UsHeaderStats {
    const live = view.source === 'tick';
    const shown = view.source !== 'none';
    return {
        open: shown ? pos(live ? index?.open : snap?.open) : undefined,
        high: shown ? view.high : undefined,
        low: shown ? view.low : undefined,
        reference: view.ref ?? pos(contract.reference),
        referenceDate: null,
        time: (live ? index?.time.slice(0, 8) : snap?.ts ? nyDateTime(snap.ts * 1000).time : '') || null,
        source: live ? 'tick' : shown ? 'snapshot' : 'none',
    };
}

export function usHeaderStats(
    contract: Pick<ContractInfo, 'us_reference' | 'reference_date'>,
    tick: SseTick | undefined,
    snap: UsSnapshot | null | undefined,
    view: Pick<UsRowView, 'source' | 'prevClose'>,
): UsHeaderStats {
    const snapTime = snap?.ts ? nyDateTime(snap.ts * 1000).time || null : null;
    const tickTime = tick?.time ? tick.time.slice(0, 8) : null;
    const tickDate = usTickTradeDate(tick);
    // 快照比 tick 新：交易日較新，或同一天時間較新
    const snapNewer = !!(tick && snap?.tradeDate && (snap.tradeDate > tickDate
        || (snap.tradeDate === tickDate && snap.ts && tick.us?.ts && snap.ts > tick.us.ts)));
    // 參考價的交易日跟著統計格的來源：快照較新時用快照的交易日（與主行 usSessionViewFor 的「昨收」一致）
    const ref = pickUsReference(snapNewer ? { date: snap!.tradeDate } : tick, snap ?? null, contract);
    const reference = pos(ref.price);
    const referenceDate = reference !== undefined ? ref.date : null;
    const base = { reference, referenceDate };
    if (view.source === 'none' || view.source === 'reference') return { ...base, time: tickTime ?? snapTime, source: 'none' };
    if (!tick || snapNewer) {
        const s = snap ?? null;
        const prev = view.prevClose;
        return {
            ...base,
            open: prev ? undefined : pos(s?.open),
            high: prev ? undefined : pos(s?.open) !== undefined ? pos(s?.high) : undefined,
            low: prev ? undefined : pos(s?.open) !== undefined ? pos(s?.low) : undefined,
            volume: prev ? undefined : pos(s?.totalVolume),
            time: snapTime ?? tickTime,
            source: s ? 'snapshot' : 'none',
        };
    }
    if (view.prevClose) return { ...base, time: tickTime ?? snapTime, source: 'tick' };
    // 同一個美東交易日的快照才拿來補（一般盤還沒開時 SDK 送空值）
    const sameDay = snap && snap.tradeDate && snap.tradeDate === tickDate ? snap : null;
    const fill = (live: string | undefined, s: number | undefined) => pos(live) ?? pos(s);
    const total = Number(tick.total_volume);
    return {
        ...base,
        open: fill(tick.open, sameDay?.open),
        high: fill(tick.high, sameDay?.high),
        low: fill(tick.low, sameDay?.low),
        volume: Number.isFinite(total) && total > 0 ? total : pos(sameDay?.totalVolume),
        time: tickTime ?? snapTime,
        source: 'tick',
    };
}
