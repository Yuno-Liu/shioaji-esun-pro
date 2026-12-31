// #762 每人、每市場、每模式只記住最後一次選擇。沒有自己的選擇才沿用另一模式。
// 從未選過才預設第一個可交易帳戶。有紀錄只恢復符合且可交易的帳戶，否則停用。
// 模式未知或名單仍屬前一模式時不通知。空回應暫留同一位址的名單，仍須重試。
// 名單包含未簽署帳戶（#16），只有已確認的模擬環境可用它交易。

import { useSyncExternalStore } from 'react';
import { canTrade } from './account-tradable';
import { fetchAccounts } from './shioaji';
import type { Account } from './types/portfolio';
import { hashPerson } from './server-adoption';
import { isEsunAccount } from './esun/order-mapping';
import { getApiBase } from './runtime';
import { isChildWindow } from './window-role';
import { knownServerInfo, lastConfirmedMode, subscribeServerInfo } from './server-info-store';

const STORAGE_KEY = 'sj-pro-accounts-selected';

export interface AccountState {
    accounts: Account[];
    selectedStock: Account | null;
    selectedFutures: Account | null;
    /** fork：頂欄的作用中帳戶，固定是上面證券／期貨兩個選取之一（不含美股 H） */
    selectedAccount?: Account | null;
    /** 複委託（美股）帳戶 H；H 和 S 可能共用 broker／account id */
    selectedIntl: Account | null;
    loaded: boolean;
    loadError: boolean;
}

const initialState: AccountState = {
    accounts: [],
    selectedStock: null,
    selectedFutures: null,
    selectedAccount: null,
    selectedIntl: null,
    loaded: false,
    loadError: false,
};
let state = initialState;
const listeners = new Set<() => void>();

export function getActiveAccount(state?: Partial<AccountState> | null): Account | null {
    const s = state ?? getAccountState();
    return s?.selectedAccount ?? s?.selectedStock ?? s?.selectedFutures ?? s?.accounts?.find((a) => a.account_type !== 'H') ?? null;
}

function emit() {
    listeners.forEach((l) => l());
}

function keyOf(a: Account) {
    return `${a.broker_id}-${a.account_id}`;
}

type Market = 'stock' | 'futures' | 'intl';
// fork：active 記頂欄最後選的是哪個市場；舊版 fork 存的是帳戶鍵，讀取時換算
type Selection = Partial<Record<Market | 'active', string>>;
type Saved = { legacy?: Selection; byLogin: Record<string, Selection> };

let person: string | undefined;
let simulation = knownServerInfo()?.simulation;
let instance = knownServerInfo()?.instance_id;
let base = getApiBase();
let listMode: boolean | undefined;
let missing = new Set<Market>();
// Each window keeps its own choices. Defaults stick within a mode but are
// never saved or inherited. Before /info, only manual edits go in pending.
const choices = new Map<string, { pick: Selection; defaults: Selection }>();

function scope(mode?: boolean) {
    return [person, mode].join(':');
}

function readChoices(): Saved {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
        if (saved.byLogin) return saved;
        // The released format has no owner. Keep the original values apart
        // from the downgrade mirror, even after a different login saves.
        const { stock, futures, intl } = saved;
        const active = saved.active && saved.active !== stock && saved.active === futures ? 'futures' : undefined;
        return { legacy: { stock, futures, intl, ...(active && { active }) }, byLogin: {} };
    } catch {
        return { byLogin: {} };
    }
}

function selection(mode?: boolean) {
    if (!choices.has(scope())) {
        const { legacy, byLogin } = readChoices();
        for (const m of [true, false, undefined]) {
            const key = scope(m);
            const pick = { ...(m === undefined ? {} : legacy), ...byLogin[key] };
            choices.set(key, { pick, defaults: {} });
        }
    }
    return choices.get(scope(mode))!;
}

function persistSelection(mode: boolean | undefined, change: Selection, saved = readChoices()) {
    Object.assign(selection(mode).pick, change);
    const { legacy, byLogin } = saved;
    const key = scope(mode);
    const pick = { ...byLogin[key], ...change };
    byLogin[key] = pick;
    if (mode !== undefined) delete byLogin[scope()];
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...legacy, ...pick, legacy, byLogin }));
    } catch { /* the in-memory choice remains authoritative */ }
}

function apply(all: Account[], fresh = true) {
    const mode = lastConfirmedMode();
    if (!all.length) {
        if (fresh) state = { ...state, loaded: true, loadError: state.accounts.length > 0 };
        return;
    }
    if (fresh || listMode === undefined) listMode = mode;
    const provisional = listMode !== mode;
    const { pick, defaults } = selection(mode);
    const pending = selection();
    if (mode !== undefined) {
        if (Object.keys(pending.pick).length) {
            persistSelection(mode, pending.pick);
            pending.pick = {};
        }
        Object.assign(defaults, pending.defaults);
        pending.defaults = {};
    }
    const paper = selection(true).pick;
    const live = selection(false).pick;
    const nextMissing = new Set<Market>();
    const inherited: Selection = {};
    let saved: Saved | undefined;
    const resolve = (market: Market, type: string) => {
        const rows = all.filter(a => a.account_type === type);
        // Until /info, a choice shared by both modes or a new edit is safe.
        if (mode === undefined && !pick[market] && paper[market] !== live[market]) return null;
        const fallback = (mode ? live : paper)[market];
        let current = pick[market];
        if (!current && fallback && simulation !== undefined) {
            // Another window may have saved this market since we cached both modes.
            saved ??= readChoices();
            current = saved.byLogin[scope(mode)]?.[market];
            if (current && !provisional) pick[market] = current;
        }
        const explicit = current ?? fallback;
        const wanted = explicit ?? defaults[market];
        if (!wanted) {
            if (provisional) return null;
            // fork：玉山由 bridge 附加，不當成預設；要用玉山由使用者選（之後會記住）
            const first = rows.find(a => canTrade(a) && !isEsunAccount(a));
            if (first) defaults[market] = keyOf(first);
            return first ?? null;
        }
        const match = rows.find(a => keyOf(a) === wanted && canTrade(a));
        if (match && explicit && !current) inherited[market] = explicit;
        if (!match) nextMissing.add(market);
        return match ?? null;
    };
    const selectedStock = resolve('stock', 'S');
    const selectedFutures = resolve('futures', 'F');
    const active = pick.active ?? (mode ? live : paper).active;
    state = {
        accounts: all,
        selectedStock,
        selectedFutures,
        selectedAccount: (active === 'futures' ? selectedFutures ?? selectedStock : selectedStock ?? selectedFutures),
        selectedIntl: resolve('intl', 'H'),
        loaded: true,
        loadError: fresh ? false : state.loadError,
    };
    if (simulation === undefined || provisional) return;
    if (Object.keys(inherited).length) persistSelection(mode, inherited, saved);
    if (!isChildWindow() && [...nextMissing].some(market => !missing.has(market))) {
        void import('./trade').then(({ notify }) => notify({
            kind: 'warn', title: '原本使用的帳戶目前無法使用，請重新選擇', body: '',
        }));
    }
    missing = nextMissing;
}

let fetching: Promise<Account[]> | null = null;
// An empty response can retain old rows with loadError for explicit bootstrap
// retries. Repeated /info events must still respect that successful read.
let lastReadEmpty = false;
let replacedExternal: Account[] | null = null;
let early: Selection = {};

// Share one read with the trade-report subscription. An old request must
// neither apply its rows nor finish a newer server's refresh.
export function loadAccountsShared(): Promise<Account[]> {
    if (fetching) return fetching;
    const mode = lastConfirmedMode();
    const request = fetchAccounts().then(async fetched => {
        let all = fetched;
        // fork：登入身分只看永豐帳戶；玉山列由 bridge 附加，person_id 可能是空的
        const rows = all.filter(a => !isEsunAccount(a));
        const id = rows[0]?.person_id;
        replacedExternal = null;
        const owner = id && rows.every(a => a.person_id === id) ? await hashPerson(id) : null;
        if (fetching !== request || base !== getApiBase() || (mode !== undefined && mode !== lastConfirmedMode())) {
            throw new Error('查詢期間伺服器模式已變更，已丟棄回應；請重新更新');
        }
        if (owner && person !== owner) {
            person = owner;
            missing.clear();
            // fork：永豐清單載入前（還不知道身分）選的玉山帳戶，沿用到這個登入
            if (Object.keys(early).length) persistSelection(lastConfirmedMode(), early);
            early = {};
        }
        // 計算身分期間玉山剛換環境：用新的玉山帳戶，不把舊環境的列寫回來
        if (replacedExternal) all = [...rows, ...replacedExternal];
        lastReadEmpty = !all.length;
        apply(all);
        emit();
        return all;
    }).catch(error => {
        if (fetching === request) {
            lastReadEmpty = false;
            state = { ...state, loaded: true, loadError: true };
            emit();
        }
        throw error;
    }).finally(() => {
        if (fetching === request) fetching = null;
    });
    fetching = request;
    return request;
}

export async function refreshAccounts(): Promise<void> {
    try { await loadAccountsShared(); } catch { /* ensureAccounts can retry */ }
}

export function ensureAccounts() {
    if (!fetching && (!state.accounts.length || state.loadError)) void refreshAccounts();
}

const stopServerInfo = subscribeServerInfo(() => {
    const info = knownServerInfo();
    const nextBase = getApiBase();
    const moved = base !== nextBase;
    const restarted = instance !== undefined && info?.instance_id !== undefined && instance !== info.instance_id;
    base = nextBase;
    instance = info?.instance_id ?? (moved ? undefined : instance);
    if (moved || restarted) {
        fetching = null;
        void refreshAccounts();
    } else if (info && state.loaded && !lastReadEmpty) {
        ensureAccounts();
    }
    if (!moved && simulation === info?.simulation) return;
    simulation = info?.simulation;
    if (moved) {
        listMode = undefined;
        state = initialState;
    } else {
        // Eligibility changed. Invalidate menus memoized on the account array.
        apply([...state.accounts], false);
    }
    emit();
});
import.meta.hot?.dispose(stopServerInfo);

const sameAccount = (a: Account, b: Account) =>
    a.account_type === b.account_type && keyOf(a) === keyOf(b);

/** fork：註冊外部帳戶（例如玉山證券帳戶）：同一帳戶（類別＋券商＋帳號）更新資料，其餘加入清單 */
export function registerExternalAccounts(external: Account[]): void {
    if (!external || external.length === 0) return;
    const merged = [...state.accounts];
    let changed = false;
    for (const a of external) {
        const index = merged.findIndex((ea) => sameAccount(ea, a));
        if (index < 0) {
            merged.push(a);
            changed = true;
        } else if (merged[index]!.signed !== a.signed || merged[index]!.username !== a.username || merged[index]!.person_id !== a.person_id) {
            merged[index] = a;
            changed = true;
        }
    }
    if (changed) {
        apply(merged, false);
        emit();
    }
}

/**
 * fork：依券商條件替換外部帳戶（例如玉山環境切換時，帳戶鍵含環境）。
 * followSwitch：使用者正在這個視窗切換環境，選取改指向新環境的同一帳號，或新環境唯一的同類帳戶。
 * 其他情況（別的裝置或視窗切換、帳戶消失）依 #762 不自動換帳戶：選取停用，等使用者重選或原帳戶回來，
 * 否則已武裝的點價與鋪單會在使用者不知情時改送正式環境。
 */
export function replaceExternalAccountsForBroker(
    isBrokerMatch: (brokerId: string) => boolean,
    nextAccounts: Account[],
    followSwitch = false,
): void {
    replacedExternal = nextAccounts;
    const mode = lastConfirmedMode();
    const { pick } = selection(mode);
    const saved = readChoices();
    const stored = saved.byLogin[scope(mode)] ?? saved.legacy;
    const moved: Selection = {};
    for (const [market, picked] of [['stock', state.selectedStock], ['futures', state.selectedFutures]] as const) {
        if (!followSwitch || !picked || !isBrokerMatch(picked.broker_id)) continue;
        const rows = nextAccounts.filter((a) => a.account_type === picked.account_type);
        if (rows.some((a) => a.broker_id === picked.broker_id)) continue;
        const target = rows.find((a) => a.account_id === picked.account_id) ?? (rows.length === 1 ? rows[0] : undefined);
        if (!target) continue;
        pick[market] = keyOf(target);
        // 別的視窗之後存了其他帳戶：只改這個視窗，不蓋掉最後的選擇
        if (stored?.[market] === keyOf(picked)) moved[market] = keyOf(target);
    }
    if (Object.keys(moved).length) persistSelection(mode, moved, saved);
    apply([...state.accounts.filter((a) => !isBrokerMatch(a.broker_id)), ...nextAccounts], false);
    emit();
}

export function selectAccount(account: Account) {
    const market = account.account_type === 'S' ? 'stock' : account.account_type === 'F' ? 'futures'
        : account.account_type === 'H' ? 'intl' : null;
    if (!market || !state.accounts.some(a => a.account_type === account.account_type
        && keyOf(a) === keyOf(account) && canTrade(a))) return;
    const change: Selection = { [market]: keyOf(account), ...(market !== 'intl' && { active: market }) };
    if (person === undefined && isEsunAccount(account)) early = { ...early, ...change };
    persistSelection(lastConfirmedMode(), change);
    apply(state.accounts, false);
    emit();
}

export function getAccountState(): AccountState {
    return state;
}

// Undefined means no usable selection. Never send to a server default.
export function accountFor(type: 'S' | 'F' | 'H'): Account | undefined {
    const acc = type === 'S' ? state.selectedStock : type === 'F' ? state.selectedFutures : state.selectedIntl;
    return acc && canTrade(acc) ? acc : undefined;
}

export function subscribeAccounts(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useAccounts(): AccountState {
    return useSyncExternalStore(
        (l) => {
            listeners.add(l);
            return () => listeners.delete(l);
        },
        () => state,
    );
}
