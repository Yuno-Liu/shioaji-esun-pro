// src/mobile/lib/stock-derivs.ts — 一檔股票的股票期貨與權證（合約資料，不含行情）
//
// - 股期：自選頁股期清單今天已經讀過全部期貨時直接用，否則只查這一檔（約 10 KB）。
// - 權證：一次回傳全部（2330 有 1,361 檔、約 0.9 MB），打開權證那一頁才讀。只留用得到的欄位，最多記 WARRANT_STOCKS 檔股票。
// - 兩者都只在記憶體，換日（台北 08:00）或伺服器通知合約清單變更就重讀；失敗不記，由使用者按［重試］。
//   以 08:00 換日：商品檔每天早上 07:45 起產生，清晨讀到的還是前一天的參考價與漲跌停。
//   重新連線也會通知（不知道斷線時有沒有變）：權證清單已經是今天的就不重讀，否則每次解鎖手機都要再抓一次。
// - 沒有任何資料時先確認不是查詢流量用完（lib/quote-quota）。
// - 只憑代碼查權證拿不到名稱、標的與履約價（lib/contracts-cache）。看過的權證另外存在本機 SEEN_KEY，
//   重新整理後仍然有名稱、也能回到標的；參考價與漲跌停不是今天的就清掉。

import { previousWeekday } from './deriv-sessions';
import { isWarrantCode } from '../../lib/contract-market';
import { getCachedContract, primeContract } from '../../lib/contracts-cache';
import { expiryTime, isStockFuture } from '../../lib/flash-link';
import { limitsCurrent } from '../../lib/limit-state';
import { confirmEmpty, noRows } from '../../lib/quote-quota';
import { fetchFutures, fetchWarrants, fetchWarrantUnderlyings } from '../../lib/shioaji';
import { onContractEvent } from '../../lib/stream';
import type { ContractInfo, Exchange } from '../../lib/types/contract';
import { peekUnderlyingFutures } from './futures-lists';

/** 最多記幾檔股票的權證 */
export const WARRANT_STOCKS = 4;
/** 最多記幾檔股票的股期 */
const FUTURES_STOCKS = 20;

/** 商品資料的日期：台北 08:00 換日，剛好是 UTC 日期 */
const productDay = (now: number) => new Date(now).toISOString().slice(0, 10);

interface Cached<T> { day: string; promise: Promise<T>; value?: T }

/** 依代碼記住結果；同一檔同時只讀一次，超過 limit 時丟掉最久沒用的 */
function dayCache<T>(limit: number, read: (code: string) => Promise<T>) {
    const entries = new Map<string, Cached<T>>();
    return {
        peek: (code: string, now = Date.now()): T | undefined => {
            const hit = entries.get(code);
            return hit?.day === productDay(now) ? hit.value : undefined;
        },
        load: (code: string, now = Date.now()): Promise<T> => {
            const day = productDay(now);
            const hit = entries.get(code);
            entries.delete(code);
            if (hit?.day === day) {
                entries.set(code, hit);
                return hit.promise;
            }
            const entry: Cached<T> = { day, promise: read(code) };
            entries.set(code, entry);
            if (entries.size > limit) entries.delete(entries.keys().next().value!);
            entry.promise.then(value => { entry.value = value; }, () => { if (entries.get(code) === entry) entries.delete(code); });
            return entry.promise;
        },
        clear: () => entries.clear(),
        /** 只留下讀到的內容符合 keep 的 */
        keepOnly: (keep: (value: T) => boolean) => {
            for (const [code, e] of [...entries]) if (e.value === undefined || !keep(e.value)) entries.delete(code);
        },
    };
}

// ---- 股期 ----

const futures = dayCache<ContractInfo[]>(FUTURES_STOCKS, async code => confirmEmpty(fetchFutures({ underlyingCode: code }), noRows));

export const peekStockFutures = (code: string): ContractInfo[] | undefined => peekUnderlyingFutures(code) ?? futures.peek(code);
export function loadStockFutures(code: string): Promise<ContractInfo[]> {
    watchContracts();
    const known = peekStockFutures(code);
    return known ? Promise.resolve(known) : futures.load(code);
}

export interface FutureGroup {
    key: string;
    /** 一般、小型 */
    label: string;
    /** 1 口＝2,000 股 */
    size: string;
    contracts: ContractInfo[];
}
export interface StockFutures {
    groups: FutureGroup[];
    /** 沒有列出的調整型契約數 */
    adjusted: number;
}

/** 除權息、減資後的調整型契約：代碼第三碼是數字，或每口股數不是 2,000／100。內容不是整數股，不能直接和股價比 */
const isAdjusted = (c: ContractInfo) => /\d$/.test(c.root ?? '') || (c.spec_kind !== 'etf_fut' && c.multiplier !== 2000 && c.multiplier !== 100);

/** 實際月份的合約：大的在前，同樣大小依月份。R1／R2 是實際月份的別名，同一個月份只列一次；已到期的不列 */
export function groupStockFutures(rows: readonly ContractInfo[], now = Date.now()): StockFutures {
    const months = new Map<string, ContractInfo>();
    // 實際月份先放，別名只在缺少那個月份時才補上
    for (const c of [...rows].sort((a, b) => Number(!!a.target_code) - Number(!!b.target_code))) {
        const ends = expiryTime(c);
        if (!isStockFuture(c) || !(Number(c.multiplier) > 0) || !/^\d{6}$/.test(c.delivery_month ?? '') || (ends !== null && now >= ends)) continue;
        const code = c.target_code || c.code;
        const key = `${c.root ?? code.slice(0, 3)} ${c.delivery_month}`;
        if (!months.has(key)) months.set(key, c.target_code ? { ...c, code, target_code: null } : c);
    }
    const all = [...months.values()];
    const groups = new Map<string, FutureGroup>();
    const listed = all.filter(c => !isAdjusted(c))
        .sort((a, b) => b.multiplier! - a.multiplier! || a.delivery_month!.localeCompare(b.delivery_month!));
    for (const c of listed) {
        const etf = c.spec_kind === 'etf_fut';
        const key = c.root ?? String(c.multiplier);
        let group = groups.get(key);
        if (!group) {
            const small = c.multiplier! < (etf ? 10_000 : 2_000);
            group = {
                key,
                label: `${small ? '小型' : '一般'}${etf ? ' ETF 期貨' : '股票期貨'}`,
                size: `1 口＝${c.multiplier!.toLocaleString('en-US')} ${etf ? '單位' : '股'}`,
                contracts: [],
            };
            groups.set(key, group);
        }
        group.contracts.push(c);
    }
    return { groups: [...groups.values()], adjusted: all.length - listed.length };
}

// ---- 權證 ----

export interface Warrant {
    code: string;
    name: string;
    exchange: Exchange;
    /** 認售 */
    put: boolean;
    strike: number;
    /** 到期日 YYYY-MM-DD */
    expiry: string;
    /** 最後交易日 YYYY-MM-DD */
    lastDay: string;
    ratio: number;
    /** 上限、下限（牛熊證的限制價）；沒有是 0 */
    upper: number;
    lower: number;
    reference: number;
    limitUp: number;
    limitDown: number;
    updated: string;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const text = (v: unknown) => (typeof v === 'string' ? v : '');

function compact(raw: ContractInfo): Warrant | null {
    const r = raw as ContractInfo & { barrier_upper?: number; barrier_lower?: number };
    if (!r || typeof r.code !== 'string' || (r.call_put !== 'C' && r.call_put !== 'P') || !(num(r.strike_price) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(r.expiry_date ?? '')) return null;
    return {
        code: r.code, name: text(r.name) || r.code, exchange: r.exchange, put: r.call_put === 'P', strike: num(r.strike_price),
        expiry: r.expiry_date!, lastDay: text(r.last_trading_date) || r.expiry_date!, ratio: num(r.exercise_ratio),
        upper: num(r.barrier_upper), lower: num(r.barrier_lower), reference: num(r.reference),
        limitUp: num(r.limit_up), limitDown: num(r.limit_down), updated: text(r.update_date),
    };
}

export interface WarrantList { stock: string; rows: Warrant[] }

/** 讀過的清單：只用來查權證的名稱、標的與履約價，所以合約變更時不清（參考價與漲跌停會看日期）。最多 WARRANT_STOCKS 檔股票 */
const readLists = new Map<string, WarrantList>();
/** 從清單點進交易頁的最近兩份（lib/symbol-list 也只記兩份）：之後又看了很多檔，上一檔／下一檔仍然查得到 */
let openedLists: WarrantList[] = [];
export function keepWarrantList(list: WarrantList): void {
    openedLists = [list, ...openedLists.filter(l => l.stock !== list.stock)].slice(0, 2);
}

const warrants = dayCache<WarrantList>(WARRANT_STOCKS, async stock => {
    const raw = await confirmEmpty(fetchWarrants(stock), noRows);
    const rows = raw.flatMap(r => compact(r) ?? []);
    if (raw.length > 0 && rows.length === 0) throw new Error('權證資料的格式看不懂');
    const list = { stock, rows };
    readLists.delete(stock);
    readLists.set(stock, list);
    if (readLists.size > WARRANT_STOCKS) readLists.delete(readLists.keys().next().value!);
    return list;
});
export const peekWarrants = (stock: string): WarrantList | undefined => warrants.peek(stock);
export function loadWarrants(stock: string): Promise<WarrantList> {
    watchContracts();
    return warrants.load(stock);
}

/** 牛證、熊證、有上下限的權證；一般權證 null。price 是那個價位的說明 */
export function warrantMark(w: Pick<Warrant, 'code' | 'name' | 'upper' | 'lower'>): { label: '牛' | '熊' | '上限' | '下限' | '上下限'; price: string } | null {
    const at = (name: string, v: number) => (v > 0 ? `${name} ${v.toLocaleString('en-US')}` : '');
    const bullBear = /[牛熊](?=[0-9A-Z]{2}$)/.exec(w.name)?.[0] ?? (/^\d{5}[CX]$/.test(w.code) ? '牛' : /^\d{5}[BY]$/.test(w.code) ? '熊' : null);
    if (bullBear === '牛' || bullBear === '熊') return { label: bullBear, price: at('限制價', w.upper || w.lower) };
    if (w.upper > 0 && w.lower > 0) return { label: '上下限', price: `${at('上限', w.upper)}、${at('下限', w.lower)}` };
    if (w.upper > 0) return { label: '上限', price: at('上限', w.upper) };
    return w.lower > 0 ? { label: '下限', price: at('下限', w.lower) } : null;
}

/** 交易頁用的完整合約 */
export function warrantContract(w: Warrant, stock: string): ContractInfo {
    return {
        region: 'TW', security_type: 'WRT', exchange: w.exchange, code: w.code, target_code: null, name: w.name, currency: 'TWD',
        reference: w.reference, limit_up: w.limitUp, limit_down: w.limitDown, day_trade: '', update_date: w.updated, category: '',
        margin_trading_balance: 0, short_selling_balance: 0, underlying_code: stock, call_put: w.put ? 'P' : 'C',
        strike_price: w.strike, expiry_date: w.expiry, last_trading_date: w.lastDay, exercise_ratio: w.ratio,
    };
}

// ---- 看過的權證（本機） ----

export const SEEN_KEY = 'sj-mobile-warrants-seen-v1';
const SEEN_MAX = 20;
type Seen = Warrant & { stock: string };

function readSeen(): Seen[] {
    try {
        const list: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
        return Array.isArray(list) ? list.filter((w): w is Seen => !!w && typeof w === 'object' && isWarrantCode(w.code)
            && typeof w.stock === 'string' && /^\w{4,8}$/.test(w.stock) && typeof w.name === 'string' && typeof w.expiry === 'string' && Number(w.strike) > 0) : [];
    } catch {
        return [];
    }
}
function saveSeen(w: Seen): void {
    try {
        localStorage.setItem(SEEN_KEY, JSON.stringify([w, ...readSeen().filter(s => s.code !== w.code)].slice(0, SEEN_MAX)));
    } catch {
        // 只是便利：存不進去時重新整理後少了名稱
    }
}

/**
 * 交易頁載入權證之前：合約快取裡沒有、或只有代碼時，用這裡讀過的資料放進去，才有名稱、履約價與標的。
 * 快取裡有名稱、但參考價與漲跌停不是今天的（前一天的，或換日時清成 0），這裡有今天的才換上；今天的不蓋掉。
 * 一次只放畫面上的這一檔：合約變更時，快取裡的每一檔都會重讀。股期不必，只憑代碼就查得到。
 */
export function primeKnownWarrant(code: string, now = Date.now()): void {
    if (!isWarrantCode(code)) return;
    const held = getCachedContract(code);
    if (held && held.security_type !== 'WRT') return;
    const named = !!held && !!held.name && held.name !== held.code;
    if (named && limitsCurrent(held, now)) return;
    let known: Seen | undefined;
    for (const { stock, rows } of [...readLists.values(), ...openedLists]) {
        const found = rows.find(w => w.code === code);
        if (found && (!known || found.updated > known.updated)) known = { ...found, stock };
    }
    if (known) saveSeen(known);
    known ??= readSeen().find(w => w.code === code);
    if (!known) return;
    const c = warrantContract(known, known.stock);
    const current = limitsCurrent(c, now);
    if (named && !current) return;
    // 不是今天的參考價與漲跌停：當成不知道，不能拿來限制今天的價格（同 lib/contracts-cache）
    primeContract(current ? c : { ...c, reference: 0, limit_up: 0, limit_down: 0 });
}

// ---- 有沒有股期或權證（交易頁要不要顯示入口） ----

/** 有權證的股票：全市場一份清單，一天讀一次 */
const underlyings = dayCache<ReadonlySet<string>>(1, async () => new Set((await confirmEmpty(fetchWarrantUnderlyings(), noRows)).map(u => u.underlying_code)));
const ALL = 'all';

/** 已經知道的答案；不知道時 undefined */
export function peekHasDerivs(code: string): boolean | undefined {
    const futs = peekStockFutures(code);
    const set = underlyings.peek(ALL);
    if ((futs && futs.length > 0) || set?.has(code)) return true;
    return futs && set ? false : undefined;
}
/** 兩種都確定沒有才回 false；查不到的當作有，打開面板會說明 */
export async function loadHasDerivs(code: string): Promise<boolean> {
    watchContracts();
    const known = peekHasDerivs(code);
    if (known !== undefined) return known;
    const inList = await underlyings.load(ALL).then(set => set.has(code), () => null);
    if (inList) return true;
    const futs = await loadStockFutures(code).catch(() => null);
    return inList === null || futs === null || futs.length > 0;
}

// ---- 合約清單變更 ----

/** 現在最新的一份商品檔是哪一天的：週末沒有新的，是星期五那一份（國定假日不知道） */
function newestProductDay(now: number): string {
    const day = productDay(now);
    return new Date(day).getUTCDay() % 6 === 0 ? previousWeekday(day) : day;
}

let watching = false;
function watchContracts(): void {
    if (watching) return;
    watching = true;
    onContractEvent(e => {
        if (!e.base_changed) return;
        if (e.security_type === 'FUT' || e.security_type == null) futures.clear();
        if (e.security_type === 'WRT' || e.security_type == null) {
            if (e.action === 'RECONNECT') warrants.keepOnly(({ rows }) => rows.some(w => w.updated === newestProductDay(Date.now())));
            else warrants.clear();
            underlyings.clear();
        }
    });
}

/** 測試用 */
export function resetStockDerivsForTest(): void {
    futures.clear();
    warrants.clear();
    underlyings.clear();
    readLists.clear();
    openedLists = [];
}
