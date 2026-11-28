// WatchlistProvider 濾掉美股成員（手機版不支援美股）：真的 useWatchlist，lib/shioaji 以假的取代。
// - items 不含美股、usHidden 為檔數；getLatestMobileWatchlist() 同一份（也不含美股）。
// - 沒有美股：items 與 hook 的陣列同一參考、usHidden 0。
// - 只濾顯示：移除、調整順序（PUT 整份）、改名（重建）送到伺服器的成員都來自 hook 內部狀態，美股仍在。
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
vi.mock('../../lib/stream', () => ({ onContractEvent: () => () => undefined, registerCodeAlias: vi.fn() }));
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
    it('items 不含美股、usHidden＝檔數；getLatestMobileWatchlist 同一份；快照只送台股', async () => {
        await mount();
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['A', 'B']);
        expect(state.usHidden).toBe(1);
        expect(getLatestMobileWatchlist()).toBe(state);
        expect(codesOf(getLatestMobileWatchlist()!.items.map(i => i.contract))).toEqual(['A', 'B']);
        for (const [cs] of api.fetchSnapshots.mock.calls as [Base[]][]) expect(codesOf(cs)).not.toContain('US:AAPL');
        // hook 的 items 沒變時，濾過的陣列沿用同一參考（下游 memo 不重算）
        const before = state.items;
        await act(async () => { root!.update(createElement(WatchlistProvider, null, createElement(Probe))); });
        expect(state).not.toBe(renders[renders.length - 2]);
        expect(state.items).toBe(before);
    });

    it('清單只有美股：items 為空、usHidden 正確', async () => {
        server = [{ id: 'main', name: '主要', contracts: [us('AAPL'), us('TSLA')] }];
        await mount();
        expect(state.items).toEqual([]);
        expect(state.usHidden).toBe(2);
    });

    it('沒有美股：與原本相同（usHidden 0、items 不另外複製）', async () => {
        server = [{ id: 'main', name: '主要', contracts: [tw('A'), tw('B')] }];
        await mount();
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['A', 'B']);
        expect(state.usHidden).toBe(0);
        const before = state.items;
        await act(async () => { root!.update(createElement(WatchlistProvider, null, createElement(Probe))); });
        expect(state.items).toBe(before);
    });

    it('移除、調整順序、改名：送到伺服器的成員來自 hook 內部狀態，美股保留', async () => {
        await mount();
        await act(async () => { state.reorderSymbol('B', 'A'); });
        await flush();
        expect(api.syncWatchlist).toHaveBeenCalledTimes(1);
        expect(codesOf(api.syncWatchlist.mock.calls[0]![1] as Base[])).toEqual(['B', 'A', 'US:AAPL']);
        expect(serverCodes('main')).toEqual(['B', 'A', 'US:AAPL']);
        expect(codesOf(state.items.map(i => i.contract))).toEqual(['B', 'A']);

        await act(async () => { await state.removeSymbol('A'); });
        await flush();
        expect(codesOf(api.removeWatchlistContracts.mock.calls[0]![1] as Base[])).toEqual(['A']);
        expect(serverCodes('main')).toEqual(['B', 'US:AAPL']);
        expect(state.usHidden).toBe(1);

        await act(async () => { await state.renameCurrentList('改名'); });
        await flush();
        expect(codesOf((api.renameWatchlist.mock.calls[0]![0] as { contracts: Base[] }).contracts)).toEqual(['B', 'US:AAPL']);
        expect(serverCodes('renamed')).toEqual(['B', 'US:AAPL']);
    });
});
