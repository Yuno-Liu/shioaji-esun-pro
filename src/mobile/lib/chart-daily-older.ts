// src/mobile/lib/chart-daily-older.ts — 日 K 往左載入更早的資料（台股、指數、期貨、選擇權；規格 §9.3）
//
// - 伺服器只有 1 分 K。每次查一段（股票 120 個日曆日、期權 35 天），收到後馬上聚合成日 K 並丟掉分鐘資料；
//   聚合用圖表原本的 aggregate＋labelTime，與第一次載入的日 K 規則完全相同（日曆日；期貨夜盤過午夜算隔天）。
// - 各段的查詢日期首尾相接、不重疊。期貨夜盤算在哪個查詢日由伺服器決定，交界那天的分鐘因此可能分在兩段：
//   早於 seam（較新那段的第一根 1 分 K）的才收，再由 joinDaily 把同一天的兩半合成一根——不會少一半，也不會算兩次。
// - 第一段（chart-history-cache）的起始日在載入更早的資料後固定（base）：隔天重抓仍從同一天起，與舊資料接得上。
//   第一段的第一根和當時不同（seam 對不上）時整份丟掉，不硬接。
// - 流量：同一時間全程式只有一個請求，換商品時先前的還沒回來就等它；每段查之前先看流量，用完或已用八成就不查；
//   查完再看一次，用完了就整段不要（可能只回了伺服器存過的那幾天）。失敗不自動重試，也不走 fetchKbars（它會重試 3 次）。
// - 空的一段不等於沒有更早的資料：流量還有、而且再往前一段也是空的，才算最早（停牌很久的股票中間會空一段）。
// - 快取：每檔一份日 K，最多 MAX_OLDER_SYMBOLS 檔（最近使用者優先）；股票 3 年約 730 根，全部約 1 MB。

import { apiGet, apiPost } from '../../lib/api';
import { checkQuoteQuota } from '../../lib/quote-quota';
import { getApiBase } from '../../lib/runtime';
import { parseUsage, quotaState, type Usage } from '../../lib/server-monitor';
import type { ContractBase } from '../../lib/types/contract';
import type { Candle, KBars } from '../../lib/types/market';
import { aggregate, dateStrOffset, kbarsToCandles } from '../../lib/utils/kbars';
import { dailyLimitDays, mobileRangeDays } from './chart-ranges';

/** 保留幾檔的較早日 K */
export const MAX_OLDER_SYMBOLS = 12;
/** 固定的起始日比現在的起始日早超過這個天數就不沿用（第一段會越抓越長） */
export const MAX_BASE_AGE_DAYS = 7;
/** 相鄰兩個交易日最多隔幾天算正常（春節連假約 12 天）；超過時要確認流量才收 */
const HOLE_DAYS = 14;
const DAY_SEC = 86_400;
const HISTORY_TIMEOUT_MS = 30_000;
const USAGE_TIMEOUT_MS = 10_000;

export interface OlderDaily {
    /** 第一段的起始日（YYYY-MM-DD）；較早的資料到它的前一天為止 */
    base: string;
    /** 第一段第一根 1 分 K 的時間 */
    seam: number;
    /** 已查到哪一天（YYYY-MM-DD） */
    from: string;
    /** 較早各段的日 K；最後一根可能只有半天，另一半在第一段（joinDaily 合併） */
    bars: Candle[];
    /** 最早一根 1 分 K 的時間；還沒有資料時＝seam */
    firstTime: number;
    /** 前面確定沒有資料了 */
    earliest: boolean;
}

/** 停下來的原因：查詢失敗、流量用完、流量剩不多、流量查不到 */
export type OlderStop = 'failed' | 'quota-used' | 'quota-low' | 'quota-unknown';

export class OlderStopError extends Error {
    constructor(readonly stop: OlderStop) {
        super(stop);
        this.name = 'OlderStopError';
    }
}

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
/** YYYY-MM-DD 加減天數（只算日期，與時區無關） */
export function shiftDate(date: string, days: number): string {
    return new Date((dayNumber(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** 接起兩段日 K；交界同一天的兩半合成一根（較早那半的開盤、較晚那半的收盤） */
export function joinDaily(older: readonly Candle[], newer: readonly Candle[]): Candle[] {
    const last = older[older.length - 1];
    const first = newer[0];
    if (!last || !first || last.time < first.time) return [...older, ...newer];
    return [
        ...older.slice(0, -1),
        { time: first.time, open: last.open, high: Math.max(last.high, first.high), low: Math.min(last.low, first.low), close: first.close, volume: last.volume + first.volume },
        ...newer.slice(1),
    ];
}

const cache = new Map<string, OlderDaily>();

function keyOf(c: ContractBase): string {
    let base = '';
    try {
        base = getApiBase();
    } catch { /* 取不到位址時查詢本身也會失敗 */ }
    return JSON.stringify([base, c.security_type, c.exchange, c.code]);
}

/** 這一檔先前載入過的較早日 K；freshStart＝現在第一段的起始日 */
export function cachedOlder(c: ContractBase, freshStart: string): OlderDaily | null {
    const key = keyOf(c);
    const hit = cache.get(key);
    if (!hit) return null;
    cache.delete(key);
    if (dayNumber(freshStart) - dayNumber(hit.base) > MAX_BASE_AGE_DAYS) return null;
    cache.set(key, hit);
    return hit;
}

export function storeOlder(c: ContractBase, older: OlderDaily): void {
    const key = keyOf(c);
    cache.delete(key);
    cache.set(key, older);
    while (cache.size > MAX_OLDER_SYMBOLS) cache.delete(cache.keys().next().value!);
}

export function dropOlder(c: ContractBase): void {
    cache.delete(keyOf(c));
}

/** 已到天數上限 */
export function olderAtLimit(older: OlderDaily, secType: ContractBase['security_type']): boolean {
    return older.from <= dateStrOffset(dailyLimitDays(secType));
}

/** 請求裡的商品欄位（同 lib/shioaji 的 fetchKbars；它沒有匯出，也不能關掉自動重試） */
const requestContract = (c: ContractBase) => ({
    security_type: c.security_type, region: c.region ?? 'TW', exchange: c.exchange, code: c.code, target_code: c.target_code || null,
});

/** 查之前的流量（quote-quota 只分「用完／還有」，這裡還要知道「剩不多」） */
async function quotaBefore(): Promise<OlderStop | null> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), USAGE_TIMEOUT_MS);
    try {
        const state = quotaState(parseUsage(await apiGet<Usage>('/api/v1/auth/usage', { signal: abort.signal })));
        if (state.percent === null) return 'quota-unknown';
        return state.tone === 'danger' ? 'quota-used' : state.tone === 'warning' ? 'quota-low' : null;
    } catch {
        return 'quota-unknown';
    } finally {
        clearTimeout(timer);
    }
}

/** 這一段中間（含頭尾）有沒有不像連假的空缺 */
function hasHole(bars: readonly Candle[], start: string, seam: number): boolean {
    const days = [dayNumber(start), ...bars.map(b => b.time / DAY_SEC), Math.floor(seam / DAY_SEC)];
    return days.some((d, i) => i > 0 && d - days[i - 1]! > HOLE_DAYS);
}

/** 進行中的請求（全程式最多一個） */
let running: Promise<unknown> | null = null;

export interface OlderRequest {
    contract: ContractBase;
    /** 目前最早的位置：還沒載入過時由第一段給 */
    from: OlderDaily;
    /** 1 分 K 標籤 → 日 K 標籤（圖表的 labelTime） */
    label: (time: number) => number;
    /** 已換商品、換週期或離開：不再送出，回來的也不用 */
    cancelled: () => boolean;
}

/**
 * 往前載入一段。回傳新的較早日 K 與這次多出來的那一段（part）；已取消時回 null；
 * 停下來時丟 OlderStopError。遇到空的一段會接著再查一段，兩段都空才算最早。
 */
export async function loadOlderPart(req: OlderRequest): Promise<{ older: OlderDaily; part: Candle[] } | null> {
    while (running) await running.catch(() => undefined);
    if (req.cancelled()) return null;
    const work = loadPart(req);
    running = work;
    try {
        return await work;
    } finally {
        running = null;
    }
}

async function loadPart({ contract, from: prev, label, cancelled }: OlderRequest): Promise<{ older: OlderDaily; part: Candle[] } | null> {
    const secType = contract.security_type;
    const limit = dateStrOffset(dailyLimitDays(secType));
    const partDays = mobileRangeDays('1D', secType);
    let from = prev.from;
    for (let empty = 0; ;) {
        const stop = await quotaBefore();
        if (cancelled()) return null;
        if (stop) throw new OlderStopError(stop);
        const end = shiftDate(from, -1);
        const wanted = shiftDate(from, -partDays);
        const start = wanted < limit ? limit : wanted;
        let part: Candle[];
        try {
            const answer = await apiPost<KBars>('/api/v1/data/kbars', { contract: requestContract(contract), start, end }, { timeoutMs: HISTORY_TIMEOUT_MS });
            if (cancelled()) return null;
            // 分鐘資料只活在這一行：聚合後就丟
            const minutes = kbarsToCandles(answer).filter(b => b.time < prev.firstTime);
            part = aggregate(minutes, 1440, 0, label);
            from = start;
            const after = await checkQuoteQuota(true);
            if (cancelled()) return null;
            if (after === 'used') throw new OlderStopError('quota-used');
            if (after === 'unknown' && (part.length === 0 || hasHole(part, start, prev.firstTime))) throw new OlderStopError('quota-unknown');
            if (part.length > 0) {
                return { older: { ...prev, from, bars: joinDaily(part, prev.bars), firstTime: minutes[0]!.time, earliest: false }, part };
            }
        } catch (e) {
            if (cancelled()) return null;
            throw e instanceof OlderStopError ? e : new OlderStopError('failed');
        }
        empty += 1;
        if (empty >= 2 || from <= limit) return { older: { ...prev, from, earliest: empty >= 2 }, part };
    }
}

// ---- 圖表下方的狀態 ----

export type OlderView =
    | { kind: 'loading' }
    | { kind: 'stopped'; stop: OlderStop }
    /** time＝圖上最早一根；end：earliest＝沒有更早的、limit＝到天數上限 */
    | { kind: 'loaded'; time: number; end: 'earliest' | 'limit' | null };

/** 只重繪狀態那一列，不重繪整張圖 */
export interface OlderStore {
    get: () => OlderView | null;
    set: (next: OlderView | null) => void;
    subscribe: (fn: () => void) => () => void;
}

export function createOlderStore(): OlderStore {
    let cur: OlderView | null = null;
    const subs = new Set<() => void>();
    return {
        get: () => cur,
        set: next => {
            if (JSON.stringify(next) === JSON.stringify(cur)) return;
            cur = next;
            for (const fn of [...subs]) fn();
        },
        subscribe: fn => {
            subs.add(fn);
            return () => { subs.delete(fn); };
        },
    };
}

/** 測試用 */
export function olderCacheSizeForTest(): number {
    return cache.size;
}
export function resetOlderForTest(): void {
    cache.clear();
    running = null;
}
