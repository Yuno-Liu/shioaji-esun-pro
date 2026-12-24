// WatchlistProvider 不再濾掉美股成員（手機版美股唯讀看盤）：真的 useWatchlist，lib/shioaji 以假的取代。
// - items 含美股、與 hook 回傳的陣列同一參考；沒有 usHidden；getLatestMobileWatchlist() 同一份。
// - 移除、調整順序以連動鍵（US:AAPL）操作美股成員。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
    fetchWatchlists: vi.fn(),
    fetchContractInfo: vi.fn(),
    resolveContract: vi.fn(),
    syncWatchlist: vi.fn(),
    createWatchlist: vi.fn(),
    renameWatchlist: vi.fn(),
    deleteWatchlist: vi.fn(),
    addWatchlistContracts: vi.fn(),
    removeWatchlistContracts: vi.fn(),
    fetchSnapshots: vi.fn(),
}));
vi.mock('../../lib/shioaji', () => api);
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: api.resolveContract, primeContract: vi.fn(), refreshCachedContracts: vi.fn() }));
vi.mock('../../lib/stream', () => ({ onContractEvent: () => () => undefined, registerCodeAlias: vi.fn(), getStreamStatus: () => 'live', subscribeStatusStore: () => () => undefined }));
vi.mock('../../lib/trade', () => ({ notify: vi.fn() }));
vi.mock('../../lib/us/us-quotes', () => ({ noteUsReference: vi.fn() }));
vi.mock('../../lib/us/us-history', () => ({ fetchUsSnapshots: vi.fn(async () => []) }));
vi.mock('../../hooks/use-us-market-clock', () => ({ useUsMarketClock: () => 0 }));
vi.mock('../../lib/us/us-contracts', () => ({
    cachedUsInfo: () => undefined,
    loadUsInfo: async () => ({}),
    resolveUsContract: vi.fn(),
    toUsContractInfo: (code: string, _info: unknown, o?: { exchange?: string }) =>
        ({ code, name: code, security_type: 'STK', exchange: o?.exchange ?? '', target_code: null, region: 'US' }),
}));

const hookOut = vi.hoisted(() => ({ last: null as { items: unknown[] } | null }));
vi.mock('../../hooks/use-watchlist', async importOriginal => {
    const mod = await importOriginal<typeof import('../../hooks/use-watchlist')>();
    return { ...mod, useWatchlist: () => { const r = mod.useWatchlist(); hookOut.last = r; return r; } };
});

import type { ContractInfo } from '../../lib/types/contract';
import { getLatestMobileWatchlist, useMobileWatchlist, WatchlistProvider, type MobileWatchlist } from './watchlist-context';

type Base = { code: string; security_type: string; exchange: string; region?: 'US' };
const tw = (code: string): Base => ({ code, security_type: 'STK', exchange: 'TSE' });
const us = (code: string): Base => ({ code, security_type: 'STK', exchange: 'NASDAQ', region: 'US' });
let server: { id: string; name: string; contracts: Base[] }[] = [];
const serverCodes = (id: string) => server.find(l => l.id === id)!.contracts.map(c => (c.region ? `US:${c.code}` : c.code));
const codesOf = (cs: readonly { code: string; region?: string | null }[]) => cs.map(c => (c.region === 'US' ? `US:${c.code}` : c.code));

let state!: MobileWatchlist;
const renders: MobileWatchlist[] = [];
function Probe() {
    state = useMobileWatchlist();
    renders.push(state);
    return null;
}
let root: ReactTestRenderer | undefined;
const data = new Map<string, string>();

const flush = async () => {
    for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 5)); });
};
async function mount() {
    await act(async () => { root = create(createElement(WatchlistProvider, null, createElement(Probe))); });
    await flush();
    expect(state.loading).toBe(false);
    expect(state.loadError).toBe(false);
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
        removeItem: (k: string) => void data.delete(k),
    });
    data.clear();
    renders.length = 0;
    server = [{ id: 'main', name: '主要', contracts: [tw('A'), us('AAPL'), tw('B')] }];
    for (const f of Object.values(api)) f.mockReset();
    const info = async (code: string) => ({ code, name: code, security_type: 'STK', exchange: 'TSE', target_code: null }) as unknown as ContractInfo;
    api.fetchContractInfo.mockImplementation(info);
    api.resolveContract.mockImplementation(info);
    api.fetchSnapshots.mockImplementation(async () => []);
    api.fetchWatchlists.mockImplementation(async () => server.map(l => ({ ...l, contracts: [...l.contracts] })));
    api.removeWatchlistContracts.mockImplementation(async (id: string, cs: Base[]) => {
        server = server.map(l => (l.id === id ? { ...l, contracts: l.contracts.filter(c => !cs.some(x => x.code === c.code && x.region === c.region)) } : l));
        return server.find(l => l.id === id);
    });
    api.syncWatchlist.mockImplementation(async (id: string, cs: ContractInfo[]) => {
        server = server.map(l => (l.id === id ? { ...l, contracts: cs.map(c => (c.region === 'US' ? us(c.code) : tw(c.code))) } : l));
        return server.find(l => l.id === id);
    });
    api.renameWatchlist.mockImplementation(async (list: { contracts: Base[] }, name: string) => {
        const created = { id: 'renamed', name, contracts: [...list.contracts] };
        server = [created];
        return created;
    });
});
afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = undefined;
    vi.unstubAllGlobals();
});

describe('WatchlistProvider：美股成員', () => {
    it('items 含美股、與 hook 同一參考；沒有 usHidden；getLatestMobileWatchlist 同一份', async () => {
        await mount();
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['A', 'US:AAPL', 'B']);
        expect(state.items).toBe(hookOut.last!.items);
        expect('usHidden' in state).toBe(false);
        expect(getLatestMobileWatchlist()).toBe(state);
        // 上游 hook 的台股快照不含美股（美股走 fetchUsSnapshots）
        for (const [cs] of api.fetchSnapshots.mock.calls as [Base[]][]) expect(codesOf(cs)).not.toContain('US:AAPL');
        const before = state.items;
        await act(async () => { root!.update(createElement(WatchlistProvider, null, createElement(Probe))); });
        expect(state).not.toBe(renders[renders.length - 2]);
        expect(state.items).toBe(before);
    });

    it('以連動鍵調整順序與移除美股成員', async () => {
        await mount();
        await act(async () => { state.reorderSymbol('US:AAPL', 'A'); });
        await flush();
        expect(api.syncWatchlist).toHaveBeenCalledTimes(1);
        expect(codesOf(api.syncWatchlist.mock.calls[0]![1] as Base[])).toEqual(['US:AAPL', 'A', 'B']);
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['US:AAPL', 'A', 'B']);

        await act(async () => { await state.removeSymbol('US:AAPL'); });
        await flush();
        expect(codesOf(api.removeWatchlistContracts.mock.calls[0]![1] as Base[])).toEqual(['US:AAPL']);
        expect(serverCodes('main')).toEqual(['A', 'B']);
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['A', 'B']);
    });
});
