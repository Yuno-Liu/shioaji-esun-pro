// src/mobile/components/options/chain-model.ts — 選擇權 T 字報價的純計算（無 React、無請求）
//
// 到期、列入哪些合約、價平基準的取法都用上游的 lib/option-expiry；這裡只有手機要的部分：
// - 每一列的買權與賣權、最靠近價平的履約價、還沒有指數時的估計位置。
// - 即時訂閱的範圍：最多 LIVE_CAP 檔履約價（買賣權各一筆＝24 筆訂閱）。
// - 一格要顯示什麼：即時的買賣價、快照的買賣價，以及這個時段的成交、之前時段的成交、還沒有成交。
// - 價平基準用加權還是台指期：看現在是什麼時段，不只看資料帶的時間（收盤後伺服器給的時間不一定可靠）。

import { taipeiParts } from '../../../lib/conditional/session';
import { displayBook, marketTime } from '../../../lib/display-book';
import { lastOpen, nextOpen } from '../../../lib/limit-state';
import { chooseAtmReference, daysLeftLabel, kindBadge, underlyingLabel, weekdayLabel, type ChainContract, type OptionExpiry } from '../../../lib/option-expiry';
import type { StrikeRange } from '../../../lib/option-window';
import type { ContractInfo } from '../../../lib/types/contract';
import type { Snapshot, SseBidAsk } from '../../../lib/types/market';
import { formatNumber } from '../../lib/num-format';
import { snapshotIsToday, trialSnapshot } from '../../lib/price-alert-rules';

/** 同時有即時報價的履約價檔數；每檔買權、賣權各一筆五檔訂閱 */
export const LIVE_CAP = 12;
/** 一次快照涵蓋畫面中心上下各幾檔（合計 39 檔、78 個合約，加上加權與台指期） */
export const NEAR_SPAN = 19;

export type Side = 'call' | 'put';

export interface ChainRow {
    strike: number;
    call?: ChainContract;
    put?: ChainContract;
}

const isCall = (c: ChainContract) => c.option_right.toUpperCase().startsWith('C');

/** 一個到期的全部履約價，由小到大 */
export function buildRows(contracts: readonly ChainContract[]): ChainRow[] {
    const rows = new Map<number, ChainRow>();
    for (const c of contracts) {
        const row = rows.get(c.strike_price) ?? { strike: c.strike_price };
        if (isCall(c)) row.call ??= c;
        else row.put ??= c;
        rows.set(c.strike_price, row);
    }
    return [...rows.values()].sort((a, b) => a.strike - b.strike);
}

/** 最靠近 price 的那一列；沒有價格或沒有列時 -1 */
export function nearestIndex(rows: readonly ChainRow[], price: number | null | undefined): number {
    if (!price || !(price > 0)) return -1;
    let best = -1;
    let gap = Infinity;
    rows.forEach((r, i) => {
        const d = Math.abs(r.strike - price);
        if (d < gap) { gap = d; best = i; }
    });
    return best;
}

/**
 * 還沒有加權或台指期報價時，先把畫面放在哪裡：買權與賣權的參考價最接近的履約價，大約就是價平。
 * 只決定位置，不標成價平，也不顯示這些參考價。
 */
export function guessIndex(rows: readonly ChainRow[]): number {
    let best = Math.floor(rows.length / 2);
    let gap = Infinity;
    rows.forEach((r, i) => {
        const c = Number(r.call?.reference), p = Number(r.put?.reference);
        if (!(c > 0) || !(p > 0)) return;
        const d = Math.abs(c - p);
        if (d < gap) { gap = d; best = i; }
    });
    return best;
}

/** 即時訂閱的列：蓋住畫面，最多 LIVE_CAP 檔。畫面還在原本的範圍內就不換，回傳同一個物件 */
export function liveWindow(visible: StrikeRange, total: number, current: StrikeRange | null): StrikeRange {
    if (total <= 0) return { first: 0, last: -1 };
    const count = visible.last - visible.first + 1;
    const start = Math.min(Math.max(0, visible.first - Math.floor((LIVE_CAP - count) / 2)), Math.max(0, total - LIVE_CAP));
    const next = { first: start, last: Math.min(total, start + LIVE_CAP) - 1 };
    if (!current || current.last >= total) return next;
    const stay = count > LIVE_CAP ? Math.abs(next.first - current.first) <= 1 : current.first <= visible.first && current.last >= visible.last;
    return stay || (next.first === current.first && next.last === current.last) ? current : next;
}

/** 範圍內的合約，離中心近的在前 */
export function contractsFrom(rows: readonly ChainRow[], range: StrikeRange, center: number): ChainContract[] {
    const picked: { d: number; c: ChainContract }[] = [];
    for (let i = Math.max(0, range.first); i <= Math.min(rows.length - 1, range.last); i++) {
        for (const c of [rows[i]!.call, rows[i]!.put]) if (c) picked.push({ d: Math.abs(i - center), c });
    }
    return picked.sort((a, b) => a.d - b.d).map(p => p.c);
}

// ---- 一格的內容 ----

export interface SideView {
    /** live：即時；snapshot：快照；empty：快照裡買賣都沒有價；missing：讀過了，伺服器沒有給這個合約；none：還沒讀到 */
    quote: 'live' | 'snapshot' | 'empty' | 'missing' | 'none';
    bid: number | null;
    ask: number | null;
    /** now：這個時段的成交；old：之前時段的成交；none：這個時段還沒有成交；trial：開盤前，可能是試撮；unread：還沒讀到 */
    trade: 'now' | 'old' | 'none' | 'trial' | 'unread';
    last: number | null;
    /** 快照是什麼時候讀的 */
    at: number | null;
}

/** 開盤前這麼久以內可能有試撮 */
const PREOPEN_MS = 30 * 60_000;

export const NO_VIEW: SideView = { quote: 'none', bid: null, ask: null, trade: 'unread', last: null, at: null };

const positive = (v: unknown): number | null => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);

/** 快照裡的成交。沒有成交量時 close 可能是參考價，不當成交；時間不合理的不說是這個時段的 */
function tradeOf(c: ContractInfo, s: Snapshot, now: number): Pick<SideView, 'trade' | 'last'> {
    const price = positive(s.close);
    if (price === null || !(Number(s.total_volume) > 0)) return { trade: 'none', last: null };
    const at = marketTime(s.datetime);
    // 只有現在真的是開盤前才說試撮：收盤後伺服器給的時間不一定可靠
    if (Number.isFinite(at) && nextOpen(c, now) - now <= PREOPEN_MS && trialSnapshot(c, s)) return { trade: 'trial', last: null };
    const fresh = Number.isFinite(at) && at <= now + 60_000 && snapshotIsToday(c, at, now);
    return { trade: fresh ? 'now' : 'old', last: price };
}

/** book：確定還在更新的即時五檔；沒有就用快照 */
export function sideView(c: ContractInfo, book: SseBidAsk | undefined, snap: Snapshot | undefined, at: number | null, now: number): SideView {
    const trade = snap ? tradeOf(c, snap, now) : { trade: 'unread' as const, last: null };
    if (book) {
        const best = displayBook(c.code, undefined, book, c.target_code);
        return { quote: 'live', bid: best?.bids[0]?.price ?? null, ask: best?.asks[0]?.price ?? null, ...trade, at };
    }
    if (!snap) return at === null ? NO_VIEW : { ...NO_VIEW, quote: 'missing', at };
    const bid = positive(snap.buy_price), ask = positive(snap.sell_price);
    return { quote: bid === null && ask === null ? 'empty' : 'snapshot', bid, ask, ...trade, at };
}

export const sameView = (a: SideView, b: SideView): boolean =>
    a === b || (a.quote === b.quote && a.bid === b.bid && a.ask === b.ask && a.trade === b.trade && a.last === b.last && a.at === b.at);

/** 即時五檔的買一賣一和快照是否相同；快照兩邊都沒有價、五檔有價時看不出來，回傳 null */
export function bookMatches(c: ContractInfo, book: SseBidAsk, snap: Snapshot): boolean | null {
    const bid = positive(snap.buy_price), ask = positive(snap.sell_price);
    const best = displayBook(c.code, undefined, book, c.target_code);
    if ((best?.bids[0]?.price ?? null) === bid && (best?.asks[0]?.price ?? null) === ask) return true;
    return bid === null && ask === null ? null : false;
}

/** 價格文字：照原值，不吸附跳動單位（級距表還沒載入時會吸錯） */
export const priceText = (v: number): string => formatNumber(v, 'en-US', { maximumFractionDigits: 2 });
/** 有讀到、但這一邊沒有人掛單：「無」；還沒讀到：「—」 */
export const quoteText = (v: SideView, side: 'bid' | 'ask'): string => (v[side] !== null ? priceText(v[side]!) : v.quote === 'live' || v.quote === 'snapshot' ? '無' : '—');
export function tradeText(v: SideView): string {
    if (v.trade === 'now') return `成交 ${priceText(v.last!)}`;
    if (v.trade === 'old') return `舊成交 ${priceText(v.last!)}`;
    return { none: '尚無成交', trial: '試撮中', unread: '成交 —' }[v.trade];
}

export function sideAriaLabel(side: Side, strike: number, v: SideView, inMoney: boolean, clock: string): string {
    const spoken = (name: string, key: 'bid' | 'ask') => (v[key] !== null ? `${name} ${priceText(v[key]!)}` : `沒有${name}`);
    const quotes = v.quote === 'none' ? '報價還沒讀到' : v.quote === 'missing' ? '伺服器沒有這個合約的報價' : v.quote === 'empty' ? `沒有買賣報價，${clock} 的快照`
        : `${spoken('買價', 'bid')}，${spoken('賣價', 'ask')}，${v.quote === 'live' ? '即時' : `${clock} 的快照`}`;
    const trade = { now: `成交 ${v.last ?? ''}`, old: `之前時段的成交 ${v.last ?? ''}`, none: '這個時段還沒有成交', trial: '開盤前試撮', unread: '' }[v.trade];
    return [`${side === 'call' ? '買權' : '賣權'} ${priceText(strike)}${inMoney ? '，價內' : ''}`, quotes, trade, '開啟交易頁'].filter(Boolean).join('，');
}

// ---- 價平的基準 ----

export interface ChainReference {
    label: string;
    value: number;
    /** 這個價格的時間，已經寫成畫面文字 */
    time: string;
}

const pad = (n: number) => String(n).padStart(2, '0');
const dayText = (ms: number) => { const p = taipeiParts(ms); return `${pad(p.mo)}/${pad(p.d)}`; };
const minuteOf = (ms: number) => { const p = taipeiParts(ms); return p.h * 60 + p.mi; };
const INDEX_OPEN = 9 * 60;
const INDEX_CLOSE = 13 * 60 + 30;

/** 時:分:秒（台北）；不是今天的加日期 */
function timeText(at: number, now: number, withSeconds: boolean): string {
    const p = taipeiParts(at);
    const sec = withSeconds ? `:${pad(new Date(at).getUTCSeconds())}` : '';
    const clock = `${pad(p.h)}:${pad(p.mi)}${sec}`;
    return dayText(at) === dayText(now) ? clock : `${dayText(at)} ${clock}`;
}

/** 加權：13:30 以後都是收盤值；09:00 以前的時間不是盤中會有的，只寫日期 */
function indexTime(at: number, now: number): string {
    const m = minuteOf(at);
    if (m >= INDEX_CLOSE) return `${dayText(at)} 收盤`;
    return m < INDEX_OPEN ? `${dayText(at)}，時間不明` : timeText(at, now, true);
}

/**
 * 加權 09:00–13:30 開盤中、而且資料是今天的，用加權；其他時間（夜盤、收盤後、休市、開盤前）用台指期近月，沒有才用加權。
 * 沒有時間的報價說不出是什麼時候的，不用。
 */
export function pickReference(underlying: string, index: Snapshot | undefined, future: Snapshot | undefined, now: number): ChainReference | null {
    const indexAt = marketTime(index?.datetime), futureAt = marketTime(future?.datetime);
    const m = minuteOf(now);
    const indexNow = m >= INDEX_OPEN && m < INDEX_CLOSE && dayText(indexAt) === dayText(now) && minuteOf(indexAt) >= INDEX_OPEN && taipeiParts(now).dow % 6 !== 0;
    const parts = [
        { label: underlyingLabel(underlying), value: Number.isFinite(indexAt) ? index?.close : null },
        { label: '台指期近月', value: Number.isFinite(futureAt) ? future?.close : null },
    ];
    const ref = chooseAtmReference(indexNow ? parts : parts.reverse());
    if (!ref) return null;
    const isFuture = ref.label === '台指期近月';
    return { label: ref.label, value: ref.value, time: isFuture ? timeText(futureAt, now, true) : indexTime(indexAt, now) };
}

export const referenceText = (r: ChainReference): string => `${r.label} ${formatNumber(r.value, 'en-US', { minimumFractionDigits: r.label === '台指期近月' ? 0 : 2, maximumFractionDigits: 2 })}（${r.time}）`;

// ---- 到期 ----

/** 選單文字：01/20 週三 月選・剩 26 天 */
export function expiryLabel(e: OptionExpiry, firstYear: string): string {
    const [y, m, d] = e.date.split('-') as [string, string, string];
    return `${y === firstYear ? '' : `${y}/`}${m}/${d} ${weekdayLabel(e)} ${kindBadge(e)}・${daysLeftLabel(e.daysLeft)}`;
}

/** 到期日短名稱：01/20 月選（選單收合時用；最大字級放不下星期與天數） */
export const expiryName = (e: OptionExpiry): string => `${e.date.slice(5).replace('-', '/')} ${kindBadge(e)}`;

export type ChainSession = 'day' | 'night' | 'preopen' | 'closed' | 'ended';

/** 現在是哪個時段（國定假日不知道，照平日算）；open：在交易時段內 */
export function chainSession(c: ContractInfo, open: boolean, now: number): ChainSession {
    if (open) return taipeiParts(lastOpen(c, now)).h >= 15 ? 'night' : 'day';
    const p = taipeiParts(now);
    if ((c.last_trading_date || c.delivery_date || '').replaceAll('/', '-') === `${p.y}-${pad(p.mo)}-${pad(p.d)}` && minuteOf(now) >= INDEX_CLOSE) return 'ended';
    return nextOpen(c, now) - now <= PREOPEN_MS ? 'preopen' : 'closed';
}
