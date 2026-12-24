// src/mobile/lib/symbol-list.ts — 交易頁［上一檔］［下一檔］的來源清單（設計規格 §7.3「上一檔／下一檔」）
//
// - 只存在記憶體：從清單點進交易頁的那一刻，把畫面上的順序抄一份（快照）；之後清單怎麼重排都不影響，不會跳來跳去或繞圈。
// - current＝清單目前走到的商品。交易頁的商品與 current 不同（從別處直接開啟）時，這份清單就不適用。
// - previous＝從交易頁的面板（股期・權證）換到另一份清單時，原本那一份：按返回鍵回到那一檔時仍然照原本的清單走。從別的頁面點進來就丟掉。
// - derived＝直接開啟交易頁時，以目前自選清單補上的一份；離開交易頁就丟掉。從清單來的 source 優先，按返回鍵回到原商品時仍可用。
// - 不讀伺服器、不訂閱行情。首屏模組，保持精簡。

import { isValidProductKey } from './product-key';

export interface SymbolEntry {
    /** 商品鍵：台股裸代碼、美股 US:CODE（含市場） */
    key: string;
    name?: string;
}

export interface SymbolList {
    /** 例如 自選「主要」、持倉、盤中異動 */
    title: string;
    entries: readonly SymbolEntry[];
    current: string;
}

/** 最多記住的檔數；超過時留目前商品前後各一半 */
export const SYMBOL_LIST_MAX = 300;

interface State {
    source: SymbolList | null;
    previous: SymbolList | null;
    derived: SymbolList | null;
}

const EMPTY: State = { source: null, previous: null, derived: null };
let state = EMPTY;
let watchOrder: { listId: string; keys: readonly string[] } | null = null;
const listeners = new Set<() => void>();

function set(next: Partial<State>): void {
    state = { ...state, ...next };
    listeners.forEach(l => l());
}

/** 去掉重複與手機不支援的商品鍵；current 不在清單內時 null */
function build(title: string, items: readonly SymbolEntry[], current: string): SymbolList | null {
    const seen = new Set<string>();
    const entries: SymbolEntry[] = [];
    for (const { key, name } of items) {
        if (seen.has(key) || !isValidProductKey(key)) continue;
        seen.add(key);
        entries.push(name ? { key, name } : { key });
    }
    const at = entries.findIndex(e => e.key === current);
    if (at < 0) return null;
    const from = Math.max(0, Math.min(at - SYMBOL_LIST_MAX / 2, entries.length - SYMBOL_LIST_MAX));
    return { title, entries: entries.slice(from, from + SYMBOL_LIST_MAX), current };
}

/** 從清單點進交易頁：記下畫面上的順序（在導覽之前呼叫）。from＝從哪一檔的交易頁點的；其他頁面不給 */
export function rememberSymbolList(title: string, items: readonly SymbolEntry[], current: string, from?: string): void {
    const { source, previous } = state;
    const left = from === undefined ? null : [source, previous].find(l => l?.current === from) ?? source;
    set({ source: build(title, items, current), previous: left, derived: null });
}

/** 直接開啟交易頁：以目前自選清單補上；null＝丟掉 */
export function deriveSymbolList(title: string, items: readonly SymbolEntry[], current: string): void {
    const derived = build(title, items, current);
    if (derived || state.derived) set({ derived });
}

export function dropDerivedSymbolList(): void {
    if (state.derived) set({ derived: null });
}

/** 適用於這個商品的清單；沒有時 null */
export function symbolListFor(code: string): SymbolList | null {
    if (state.source?.current === code) return state.source;
    if (state.previous?.current === code) return state.previous;
    return state.derived?.current === code ? state.derived : null;
}

/**
 * 不是從清單點進來（搜尋、指數列、相關公司）時，在導覽之前呼叫：之前的清單剛好停在這一檔的話丟掉，改用目前自選清單。
 * 返回鍵與［交易］分頁不呼叫，回到原本的頁面時清單還在。
 */
export function dropSourceSymbolList(code: string): void {
    if (state.source?.current === code) set({ source: null });
    if (state.previous?.current === code) set({ previous: null });
}

/**
 * 在同一份清單裡換商品（上一檔／下一檔、或以搜尋換到清單裡的另一檔）。
 * 其他情況（用自選補上的清單、或換到清單外）時，剛好停在 to 的舊來源清單不適用，丟掉。
 */
export function moveSymbolList(from: string, to: string): void {
    const list = symbolListFor(from);
    const next = list?.entries.some(e => e.key === to) ? { ...list, current: to } : null;
    if (next && list === state.source) {
        set({ source: next });
        return;
    }
    // 已經返回原本那一檔，照原本的清單走下去
    if (next && list === state.previous) {
        set({ source: next, previous: null });
        return;
    }
    dropSourceSymbolList(to);
    if (next) set({ derived: next });
}

export function subscribeSymbolList(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function getSymbolListState(): State {
    return state;
}

/** 自選頁：記下某張清單目前畫面上的順序（排序後），直接開啟交易頁時沿用 */
export function noteWatchOrder(listId: string, keys: readonly string[]): void {
    watchOrder = { listId, keys };
}

/** 依自選頁最近一次顯示的順序排列；沒有紀錄或是別張清單時照原順序，紀錄裡沒有的接在最後 */
export function inWatchOrder<T extends SymbolEntry>(listId: string, items: readonly T[]): readonly T[] {
    if (watchOrder?.listId !== listId) return items;
    const at = new Map(watchOrder.keys.map((k, i) => [k, i]));
    const rank = (e: T) => at.get(e.key) ?? at.size;
    return [...items].sort((a, b) => rank(a) - rank(b));
}

/** 測試用 */
export function resetSymbolListForTest(): void {
    state = EMPTY;
    watchOrder = null;
    listeners.forEach(l => l());
}
