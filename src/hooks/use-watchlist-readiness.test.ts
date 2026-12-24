import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    info: vi.fn(),
    sync: vi.fn(),
    fetchLists: vi.fn(),
    create: vi.fn(),
    rename: vi.fn(),
    add: vi.fn(),
    remove: vi.fn(),
    snapshots: vi.fn(),
    contractEvent: null as null | ((event: { base_changed: boolean; info_changed: boolean; security_type: string }) => void),
    stream: { status: 'live', listeners: new Set<() => void>() },
}));
vi.mock('../lib/shioaji', () => ({
    fetchWatchlists: mocks.fetchLists,
    resolveContract: mocks.resolve,
    fetchContractInfo: mocks.info,
    syncWatchlist: mocks.sync,
    createWatchlist: mocks.create,
    renameWatchlist: mocks.rename,
    deleteWatchlist: async () => undefined,
    addWatchlistContracts: mocks.add,
    removeWatchlistContracts: mocks.remove,
    fetchSnapshots: mocks.snapshots,
}));
vi.mock('../lib/contracts-cache', () => ({
    ensureContract: mocks.resolve,
    primeContract: vi.fn(),
    keepWarrantDetails: (c: unknown) => c,
}));
vi.mock('../lib/stream', () => ({
    onContractEvent: (handler: NonNullable<typeof mocks.contractEvent>) => {
        mocks.contractEvent = handler;
        return () => { if (mocks.contractEvent === handler) mocks.contractEvent = null; };
    },
    registerCodeAlias: vi.fn(),
    getStreamStatus: () => mocks.stream.status,
    subscribeStatusStore: (listener: () => void) => {
        mocks.stream.listeners.add(listener);
        return () => void mocks.stream.listeners.delete(listener);
    },
}));
vi.mock('../lib/trade', () => ({ notify: vi.fn() }));

const { RECOVER_GAPS_MS, RECOVER_MIN_GAP_MS, useWatchlist } = await import('./use-watchlist');
const { isExpiredMember } = await import('../lib/watchlist-expired');
type State = ReturnType<typeof useWatchlist>;
let state!: State;
let root: ReactTestRenderer | undefined;
const data = new Map<string, string>();

function Probe() {
    state = useWatchlist();
    return null;
}

/** 存檔前讀不到清單時會隔 0.5 秒再讀一次 */
const secondRead = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    });
    data.clear();
    mocks.contractEvent = null;
    mocks.stream.status = 'live';
    mocks.resolve.mockReset().mockImplementation(async (code: string) => ({
        code, security_type: 'STK', exchange: 'TSE', target_code: null,
    }));
    mocks.info.mockReset().mockImplementation(async (code: string) => ({
        code, security_type: 'STK', exchange: 'TSE', target_code: null,
    }));
    mocks.sync.mockReset().mockResolvedValue(undefined);
    mocks.create.mockReset().mockResolvedValue(undefined);
    mocks.rename.mockReset().mockResolvedValue(undefined);
    mocks.add.mockReset().mockResolvedValue(undefined);
    mocks.remove.mockReset().mockResolvedValue(undefined);
    mocks.snapshots.mockReset().mockResolvedValue([]);
    mocks.fetchLists.mockReset().mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: [{ code: '2330', security_type: 'STK' }] },
        { id: 'second', name: '第二組', contracts: [{ code: '2317', security_type: 'STK' }] },
    ]);
});

it('uses watchlist Base identity to request only Info for typed contracts', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: [
            { code: '2330', security_type: 'STK', exchange: 'TSE' },
            { code: 'TXFR1', security_type: 'FUT', exchange: 'TAIFEX' },
        ] },
    ]);
    mocks.info.mockImplementation(async (code: string, securityType: string) => ({
        code, security_type: securityType,
        exchange: securityType === 'FUT' ? 'TAIFEX' : 'TSE',
        target_code: securityType === 'FUT' ? 'TXFI6' : null,
    }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(mocks.info.mock.calls.map(([code, type]) => [code, type])).toEqual([
        ['2330', 'STK'], ['TXFR1', 'FUT'],
    ]);
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(state.items[1]?.contract.target_code).toBe('TXFI6');
});

it('keeps generic lookup for warrants whose Info requires an underlying shard', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: [
            { code: 'W123', security_type: 'WRT', exchange: 'TSE' },
        ] },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    expect(mocks.resolve).toHaveBeenCalledWith('W123', 'WRT');
    expect(mocks.info).not.toHaveBeenCalled();
});
afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('keeps a member that failed to load in its place, and retry restores it', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.info.mockImplementation(async (code: string) => {
        if (code === 'C') throw new Error('broker unavailable');
        return { code, security_type: 'STK', exchange: 'TSE', target_code: null };
    });
    await act(async () => { root = create(createElement(Probe)); });
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map((item) => [item.contract.code, isExpiredMember(item.contract)])).toEqual([['A', false], ['B', false], ['C', true]]);
    expect(mocks.sync).not.toHaveBeenCalled();

    mocks.info.mockImplementation(async (code: string) => ({
        code, security_type: 'STK', exchange: 'TSE', target_code: null,
    }));
    await act(async () => { state.retryLoad(); });
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map((item) => item.contract.code)).toEqual(['A', 'B', 'C']);
});

it('shows the first resolved product while another watchlist contract is still pending', async () => {
    let finishSlow!: (value: { code: string; security_type: string; exchange: string; target_code: null }) => void;
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.info.mockImplementation((code: string) => {
        if (code === 'A') return Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null });
        return new Promise((resolve) => { finishSlow = resolve; });
    });

    await act(async () => { root = create(createElement(Probe)); });
    expect(state.loading).toBe(true);
    expect(state.items.map((item) => item.contract.code)).toEqual(['A']);
    expect(mocks.sync).not.toHaveBeenCalled();
    await act(async () => {
        await state.removeSymbol('A');
        await expect(state.addSymbol('C')).rejects.toThrow('自選清單載入中');
    });
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
    expect(state.items.map((item) => item.contract.code)).toEqual(['A']);

    await act(async () => { finishSlow({ code: 'B', security_type: 'STK', exchange: 'TSE', target_code: null }); });
    expect(state.loading).toBe(false);
    expect(state.items.map((item) => item.contract.code)).toEqual(['A', 'B']);
});

// fork：價格不等最慢的一檔商品資料
const pendingInfo = (slow: string[]) => {
    const finish = new Map<string, () => void>();
    const info = (code: string) => ({ code, security_type: 'STK', exchange: 'TSE', target_code: null });
    mocks.info.mockImplementation((code: string) => slow.includes(code)
        ? new Promise((resolve) => { finish.set(code, () => resolve(info(code))); })
        : Promise.resolve(info(code)));
    return finish;
};
const askedCodes = () => mocks.snapshots.mock.calls.map(([contracts]) => contracts.map(({ code }: { code: string }) => code));
const prices = () => state.items.map((item) => [item.contract.code, item.snapshot?.close]);

it('一檔商品資料很慢：其他列先出現並有價格，順序照清單；慢的到了只補查它自己', async () => {
    vi.useFakeTimers();
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C', 'D'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    const finish = pendingInfo(['B']);
    mocks.snapshots.mockImplementation(async (contracts: { code: string }[]) => contracts.map(({ code }) => ({ code, close: code.charCodeAt(0), datetime: '2026-12-24T09:00:00' })));
    await act(async () => { root = create(createElement(Probe)); });
    expect(askedCodes()).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(prices()).toEqual([['A', 65], ['C', 67], ['D', 68]]);
    expect(state.loading).toBe(true); // 還不能編輯
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(askedCodes()).toEqual([['A', 'C', 'D']]);
    await act(async () => { finish.get('B')!(); });
    expect(state.loading).toBe(false);
    expect(prices()).toEqual([['A', 65], ['B', 66], ['C', 67], ['D', 68]]);
    expect(askedCodes()).toEqual([['A', 'C', 'D'], ['B']]);
});

it('載入中換清單：舊清單不再查價，也不蓋掉新清單', async () => {
    vi.useFakeTimers();
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '第二組', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    const finish = pendingInfo(['B']);
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    await act(async () => { finish.get('B')!(); });
    expect(state.items.map((item) => item.contract.code)).toEqual(['X']);
    expect(askedCodes()).toEqual([['X']]);
});

it('第一次載入中收到商品異動：不丟掉已讀的重來，讀完再重讀一次', async () => {
    vi.useFakeTimers();
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    const finish = pendingInfo(['B']);
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => {
        mocks.contractEvent?.({ base_changed: true, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.info).toHaveBeenCalledTimes(2);
    mocks.info.mockImplementation(async (code: string) => ({ code, security_type: 'STK', exchange: 'TSE', target_code: null, reference: 200 }));
    await act(async () => { finish.get('B')!(); });
    expect(mocks.info).toHaveBeenCalledTimes(4);
    expect(state.loading).toBe(false);
    expect(state.items.map((item) => [item.contract.code, item.contract.reference])).toEqual([['A', 200], ['B', 200]]);
    // 之後的異動照常立即重讀
    await act(async () => {
        mocks.contractEvent?.({ base_changed: true, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(mocks.info).toHaveBeenCalledTimes(6);
});

it('keeps the final custom order on the server after rapid moves complete out of order', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });

    let savedOrder = ['A', 'B', 'C'];
    const completeWrites: Array<() => void> = [];
    mocks.sync.mockImplementation((_id: string, contracts: Array<{ code: string }>) =>
        new Promise<void>((resolve) => {
            completeWrites.push(() => {
                savedOrder = contracts.map((contract) => contract.code);
                resolve();
            });
        }),
    );

    await act(async () => {
        state.reorderSymbol('A', 'C');
        state.reorderSymbol('B', 'C');
    });
    expect(state.items.map((item) => item.contract.code)).toEqual(['C', 'B', 'A']);
    expect(completeWrites).toHaveLength(1);
    await act(async () => { completeWrites[0]?.(); });
    expect(completeWrites).toHaveLength(2);
    await act(async () => { completeWrites[1]?.(); });
    expect(savedOrder).toEqual(state.items.map((item) => item.contract.code));
});

it('keeps a local move visible when a contract event arrives before its sync finishes', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    mocks.sync.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers();

    await act(async () => { state.reorderSymbol('A', 'C'); });
    expect(state.items.map((item) => item.contract.code)).toEqual(['B', 'C', 'A']);
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(state.items.map((item) => item.contract.code)).toEqual(['B', 'C', 'A']);
});

it('刪掉最後一份清單後收到商品檔異動，仍是空清單，不顯示載入失敗', async () => {
    mocks.fetchLists.mockResolvedValue([{ id: 'only', name: '我的自選', contracts: [{ code: 'A', security_type: 'STK' }] }]);
    await act(async () => { root = create(createElement(Probe)); });
    mocks.fetchLists.mockResolvedValue([]);
    await act(async () => { await state.deleteCurrentList(); });
    expect(state).toMatchObject({ activeListId: '', loading: false, loadError: false });
    vi.useFakeTimers();
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(state).toMatchObject({ loading: false, loadError: false });
});

it('keeps the saved order visible while a contract-event refresh resolves out of order', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    vi.useFakeTimers();
    mocks.info.mockImplementation((code: string) => code === 'B'
        ? Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null })
        : new Promise(() => undefined));

    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(state.items.map((item) => item.contract.code)).toEqual(['A', 'B', 'C']);
});

it('includes an add that completes before a queued reorder PUT', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '我的自選', contracts: serverOrder.map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    let finishAdd!: () => void;
    mocks.add.mockImplementation(() => new Promise<void>((resolve) => {
        finishAdd = () => { serverOrder.push('D'); resolve(); };
    }));
    mocks.sync.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        serverOrder = contracts.map((contract) => contract.code);
    });

    let adding!: Promise<unknown>;
    await act(async () => { adding = state.addSymbol('D'); });
    expect(mocks.add).toHaveBeenCalledTimes(1);
    await act(async () => { state.reorderSymbol('A', 'C'); });
    expect(state.items.map((item) => item.contract.code)).toEqual(['B', 'C', 'A']);
    expect(mocks.sync).not.toHaveBeenCalled();
    await act(async () => { finishAdd(); await adding; });
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    expect(mocks.sync.mock.calls[0]?.[1].map((contract: { code: string }) => contract.code)).toEqual(['B', 'C', 'A', 'D']);
    expect(serverOrder).toEqual(['B', 'C', 'A', 'D']);
    expect(state.items.map((item) => item.contract.code)).toEqual(serverOrder);
});

it('does not restore a removed symbol through a queued reorder PUT', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '我的自選', contracts: serverOrder.map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    let finishRemove!: () => void;
    mocks.remove.mockImplementation(() => new Promise<void>((resolve) => {
        finishRemove = () => { serverOrder = serverOrder.filter((code) => code !== 'B'); resolve(); };
    }));
    mocks.sync.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        serverOrder = contracts.map((contract) => contract.code);
    });

    let removing!: Promise<unknown>;
    await act(async () => { removing = state.removeSymbol('B'); });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    await act(async () => { state.reorderSymbol('A', 'C'); });
    expect(mocks.sync).not.toHaveBeenCalled();
    await act(async () => { finishRemove(); await removing; });
    expect(serverOrder).toEqual(['C', 'A']);
    expect(state.items.map((item) => item.contract.code)).toEqual(serverOrder);
});

it('lets another list save while the first list has a pending PUT', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: ['X', 'Y'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    let finishFirst!: () => void;
    mocks.sync.mockImplementation((id: string) => id === 'first'
        ? new Promise<void>((resolve) => { finishFirst = resolve; })
        : Promise.resolve());

    await act(async () => { state.reorderSymbol('A', 'B'); });
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.reorderSymbol('X', 'Y'); });
    expect(mocks.sync.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
    await act(async () => { finishFirst(); });
});

it('keeps the desired order when switching away and back during a pending PUT', async () => {
    let firstOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '一', contracts: firstOrder.map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    let finishSync!: () => void;
    mocks.sync.mockImplementation((_id: string, contracts: Array<{ code: string }>) =>
        new Promise<void>((resolve) => {
            finishSync = () => { firstOrder = contracts.map((contract) => contract.code); resolve(); };
        }));

    await act(async () => { state.reorderSymbol('A', 'C'); });
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    expect(state.items.map((item) => item.contract.code)).toEqual(['B', 'C', 'A']);
    await act(async () => { finishSync(); });
    expect(firstOrder).toEqual(['B', 'C', 'A']);
    expect(state.items.map((item) => item.contract.code)).toEqual(firstOrder);
});

it('replays a deferred contract refresh after the reordered list is saved', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '我的自選', contracts: serverOrder.map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { root = create(createElement(Probe)); });
    let finishSync!: () => void;
    mocks.sync.mockImplementation((_id: string, contracts: Array<{ code: string }>) =>
        new Promise<void>((resolve) => {
            finishSync = () => { serverOrder = contracts.map((contract) => contract.code); resolve(); };
        }));
    mocks.info.mockImplementation(async (code: string) => ({
        code, name: '更新後', security_type: 'STK', exchange: 'TSE', target_code: null,
    }));
    vi.useFakeTimers();

    await act(async () => { state.reorderSymbol('A', 'C'); });
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => { finishSync(); });
    expect(state.items.map((item) => item.contract.code)).toEqual(['B', 'C', 'A']);
    expect(state.items.every((item) => (item.contract as { name?: string }).name === '更新後')).toBe(true);
});

it('does not let an older refresh from another list replace a newer saved order', async () => {
    let firstOrder = ['A', 'B'];
    let secondOrder = ['X', 'Y'];
    const snapshot = () => [
        { id: 'first', name: '一', contracts: firstOrder.map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: secondOrder.map((code) => ({ code, security_type: 'STK' })) },
    ];
    let finishOldRefresh!: (lists: ReturnType<typeof snapshot>) => void;
    let fetchCount = 0;
    mocks.fetchLists.mockImplementation(() => {
        fetchCount += 1;
        // 1 boot, 2 pre-PUT conflict check, 3 the follow-up read
        if (fetchCount === 3) {
            const old = snapshot();
            return new Promise((resolve) => { finishOldRefresh = () => resolve(old); });
        }
        return Promise.resolve(snapshot());
    });
    mocks.sync.mockImplementation(async (id: string, contracts: Array<{ code: string }>) => {
        if (id === 'first') firstOrder = contracts.map(({ code }) => code);
        else secondOrder = contracts.map(({ code }) => code);
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await vi.waitFor(() => expect(fetchCount).toBe(3));
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.reorderSymbol('X', 'Y'); });
    await vi.waitFor(() => expect(fetchCount).toBe(5));
    await act(async () => { finishOldRefresh(snapshot()); });
    await act(async () => { state.setActiveList('first'); });
    await act(async () => { state.setActiveList('second'); });
    expect(secondOrder).toEqual(['Y', 'X']);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(secondOrder);
});

it('uses an earlier saved-list response while a newer cross-list GET is pending', async () => {
    let firstOrder = ['A', 'B'];
    let secondOrder = ['X', 'Y'];
    const snapshot = () => [
        { id: 'first', name: '一', contracts: firstOrder.map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: secondOrder.map((code) => ({ code, security_type: 'STK' })) },
    ];
    let finishFirstGet!: () => void;
    let finishSecondGet!: () => void;
    let fetchCount = 0;
    mocks.fetchLists.mockImplementation(() => {
        fetchCount += 1;
        const response = snapshot();
        // Each save reads the list first (conflict check), then again after the PUT.
        if (fetchCount === 3) return new Promise((resolve) => { finishFirstGet = () => resolve(response); });
        if (fetchCount === 5) return new Promise((resolve) => { finishSecondGet = () => resolve(response); });
        return Promise.resolve(response);
    });
    mocks.sync.mockImplementation(async (id: string, contracts: Array<{ code: string }>) => {
        if (id === 'first') firstOrder = contracts.map(({ code }) => code);
        else secondOrder = contracts.map(({ code }) => code);
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await vi.waitFor(() => expect(fetchCount).toBe(3));
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.reorderSymbol('X', 'Y'); });
    await vi.waitFor(() => expect(fetchCount).toBe(5));
    await act(async () => { finishFirstGet(); });
    await act(async () => { state.setActiveList('first'); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B', 'A']);
    await act(async () => { finishSecondGet(); });
});

it('rolls back an unsaved move when a later add succeeds after its PUT fails', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '一', contracts: serverOrder.map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    mocks.add.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        serverOrder.push(...contracts.map(({ code }) => code));
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => {
        state.reorderSymbol('A', 'C');
        await state.addSymbol('D');
    });
    await vi.waitFor(() => expect(state.items.map(({ contract }) => contract.code)).toEqual(serverOrder));
    expect(serverOrder).toEqual(['A', 'B', 'C', 'D']);
    expect(state.loadError).toBe(false);
});

it('keeps a confirmed add made before a later reorder PUT fails', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '一', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.add.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        serverOrder.push(...contracts.map(({ code }) => code));
    });
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await state.addSymbol('D'); });
    await act(async () => { state.reorderSymbol('A', 'C'); });
    await vi.waitFor(() => expect(state.items.map(({ contract }) => contract.code)).toEqual(serverOrder));
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(serverOrder);
});

it('recovers to the last committed order when a later reorder PUT fails after stale GETs', async () => {
    let serverOrder = ['A', 'B', 'C'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '一', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    let writes = 0;
    mocks.sync.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        writes += 1;
        if (writes === 2) throw new Error('second PUT failed');
        serverOrder = contracts.map(({ code }) => code);
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'C'); });
    await vi.waitFor(() => expect(serverOrder).toEqual(['B', 'C', 'A']));
    await act(async () => { state.reorderSymbol('C', 'A'); });
    await vi.waitFor(() => expect(writes).toBe(2));
    await vi.waitFor(() => expect(state.items.map(({ contract }) => contract.code)).toEqual(serverOrder));
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(serverOrder);
});

it('uses raw failed-PUT recovery when another list commits during the recovery GET', async () => {
    let firstOrder = ['A', 'B', 'C'];
    let secondOrder = ['X', 'Y'];
    let reads = 0;
    let finishRecovery!: () => void;
    const snapshot = () => [
        { id: 'first', name: '一', contracts: firstOrder.map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: secondOrder.map((code) => ({ code, security_type: 'STK' })) },
    ];
    mocks.fetchLists.mockImplementation(() => {
        reads += 1;
        // 1 boot, 2 pre-PUT conflict check, 3 the add's refresh, 4 recovery
        if (reads === 4) return new Promise((resolve) => {
            const raw = snapshot();
            // Recovery reads an older successful snapshot that has not yet
            // observed the committed POST.
            raw[0]!.contracts = ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK' }));
            finishRecovery = () => resolve(raw);
        });
        return Promise.resolve(snapshot());
    });
    let failFirst!: () => void;
    mocks.sync.mockImplementation((id: string, contracts: Array<{ code: string }>) => {
        if (id === 'first') return new Promise<void>((_resolve, reject) => {
            failFirst = () => reject(new Error('PUT failed'));
        });
        secondOrder = contracts.map(({ code }) => code);
        return Promise.resolve();
    });
    mocks.add.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        firstOrder.push(...contracts.map(({ code }) => code));
    });
    await act(async () => { root = create(createElement(Probe)); });
    let adding!: Promise<unknown>;
    await act(async () => {
        state.reorderSymbol('A', 'C');
        adding = state.addSymbol('D');
        await Promise.resolve();
        await Promise.resolve();
    });
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalled());
    await act(async () => { failFirst(); await adding; });
    await vi.waitFor(() => expect(reads).toBe(4));
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.reorderSymbol('X', 'Y'); });
    await vi.waitFor(() => expect(secondOrder).toEqual(['Y', 'X']));
    await act(async () => { finishRecovery(); });
    expect(state.serverLists.find((list) => list.id === 'first')?.contracts.map(({ code }) => code)).toEqual(firstOrder);
    expect(state.serverLists.find((list) => list.id === 'second')?.contracts.map(({ code }) => code)).toEqual(secondOrder);
    await act(async () => { state.setActiveList('first'); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(firstOrder);
});

it('keeps a committed move when its follow-up list GET fails', async () => {
    let serverOrder = ['A', 'B', 'C'];
    let fetchCount = 0;
    mocks.fetchLists.mockImplementation(async () => {
        fetchCount += 1;
        // 1 boot, 2 pre-PUT conflict check, 3 the follow-up read
        if (fetchCount === 3) throw new Error('GET failed after PUT');
        return [{ id: 'first', name: '一', contracts: serverOrder.map((code) => ({ code, security_type: 'STK' })) }];
    });
    let finishPut!: () => void;
    mocks.sync.mockImplementation((_id: string, contracts: Array<{ code: string }>) =>
        new Promise<void>((resolve) => {
            finishPut = () => { serverOrder = contracts.map(({ code }) => code); resolve(); };
        }));
    await act(async () => { root = create(createElement(Probe)); });
    vi.useFakeTimers();
    await act(async () => { state.reorderSymbol('A', 'C'); });
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    await act(async () => { finishPut(); });
    expect(serverOrder).toEqual(['B', 'C', 'A']);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(serverOrder);
    expect(state.loadError).toBe(false);
});

it('keeps a committed order when its follow-up list GET returns a stale snapshot', async () => {
    let serverOrder = ['A', 'B'];
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    mocks.sync.mockImplementation(async (_id: string, contracts: Array<{ code: string }>) => {
        serverOrder = contracts.map(({ code }) => code);
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await vi.waitFor(() => expect(serverOrder).toEqual(['B', 'A']));
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(serverOrder);
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(serverOrder);
});

it('keeps failed-save retry visible after switching away and back', async () => {
    let fetchCount = 0;
    mocks.fetchLists.mockImplementation(async () => {
        fetchCount += 1;
        if (fetchCount > 1) throw new Error('recovery GET failed');
        return [
            { id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
            { id: 'second', name: '二', contracts: [{ code: 'X', security_type: 'STK' }] },
        ];
    });
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await vi.waitFor(() => expect(state.loadError).toBe(true));
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    expect(state.loadError).toBe(true);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B', 'A']);
});

it('renames from the server order when a preceding reorder PUT fails', async () => {
    let current = {
        id: 'first', name: '舊名',
        contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })),
    };
    mocks.fetchLists.mockImplementation(async () => [current]);
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    mocks.rename.mockImplementation(async (list: typeof current, name: string) => {
        current = { id: 'renamed', name, contracts: list.contracts };
        return current;
    });
    await act(async () => { root = create(createElement(Probe)); });
    let renamed!: Promise<boolean>;
    await act(async () => {
        state.reorderSymbol('A', 'B');
        renamed = state.renameCurrentList('新名');
    });
    await act(async () => { expect(await renamed).toBe(true); });
    expect(mocks.rename.mock.calls[0]?.[0].contracts.map((contract: { code: string }) => contract.code)).toEqual(['A', 'B']);
    expect(state.activeListId).toBe('renamed');
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B']);
});

it('renames with confirmed additions and order even when the pre-rename GET is stale', async () => {
    const stale = {
        id: 'first', name: '舊名',
        contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })),
    };
    mocks.fetchLists.mockResolvedValue([stale]);
    mocks.rename.mockImplementation(async (list: typeof stale, name: string) => ({
        ...list, id: 'renamed', name,
    }));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await state.addSymbol('D'); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await vi.waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(true); });
    expect(mocks.rename.mock.calls[0]?.[0].contracts.map((contract: { code: string }) => contract.code)).toEqual(['B', 'A', 'D']);
});

it('disables add and remove while a rename is replacing the list id', async () => {
    let finishRename!: () => void;
    const oldList = {
        id: 'first', name: '舊名',
        contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })),
    };
    mocks.fetchLists.mockResolvedValue([
        oldList,
        { id: 'second', name: '另一組', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    mocks.rename.mockImplementation(() => new Promise((resolve) => {
        finishRename = () => resolve({ ...oldList, id: 'renamed', name: '新名' });
    }));
    await act(async () => { root = create(createElement(Probe)); });

    let renaming!: Promise<boolean>;
    await act(async () => { renaming = state.renameCurrentList('新名'); });
    expect(state.loading).toBe(true);
    await act(async () => {
        await expect(state.addSymbol('C')).rejects.toThrow('自選清單更新中');
        await state.removeSymbol('A');
        state.setActiveList('second');
    });
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(state.activeListId).toBe('first');
    await act(async () => { finishRename(); await renaming; });
    expect(state.loading).toBe(false);
});

it('allows switching lists while an unrelated contract Info is still loading', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '二', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    mocks.info.mockImplementation((code: string) => code === 'B'
        ? new Promise(() => undefined)
        : Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(state.loading).toBe(true);
    expect(state.structureBusy).toBe(false);
    await act(async () => { state.setActiveList('second'); });
    expect(state.activeListId).toBe('second');
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['X']);
});

it('rejects an add whose contract lookup completes after the list was renamed', async () => {
    const oldList = {
        id: 'first', name: '舊名',
        contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })),
    };
    mocks.fetchLists.mockResolvedValue([oldList]);
    mocks.rename.mockResolvedValue({ ...oldList, id: 'renamed', name: '新名' });
    let finishResolve!: () => void;
    mocks.resolve.mockImplementation((code: string) => code === 'C'
        ? new Promise((resolve) => {
            finishResolve = () => resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null });
        })
        : Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null }));
    await act(async () => { root = create(createElement(Probe)); });

    let adding!: Promise<unknown>;
    await act(async () => { adding = state.addSymbol('C'); });
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(true); });
    await act(async () => {
        finishResolve();
        await expect(adding).rejects.toThrow('自選清單已切換');
    });
    expect(mocks.add).not.toHaveBeenCalled();
});

it('keeps a completed rename when the follow-up list GET fails', async () => {
    const oldList = {
        id: 'first', name: '舊名',
        contracts: [{ code: 'A', security_type: 'STK' }],
    };
    let reads = 0;
    mocks.fetchLists.mockImplementation(async () => {
        reads += 1;
        if (reads === 3) throw new Error('GET failed');
        return [oldList];
    });
    mocks.rename.mockResolvedValue({ ...oldList, id: 'renamed', name: '新名' });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(true); });
    expect(state.activeListId).toBe('renamed');
    expect(state.serverLists.map((list) => list.id)).toEqual(['renamed']);
});

it('keeps a completed add when the follow-up list GET fails', async () => {
    const list = {
        id: 'first', name: '我的自選',
        contracts: [{ code: 'A', security_type: 'STK' }],
    };
    let reads = 0;
    mocks.fetchLists.mockImplementation(async () => {
        reads += 1;
        if (reads === 2) throw new Error('GET failed');
        return [list];
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { expect((await state.addSymbol('B')).code).toBe('B'); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B']);
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(['A', 'B']);
});

it('shows an available product when the first watchlist contract is slow', async () => {
    let finishFirst!: (value: { code: string; security_type: string; exchange: string; target_code: null }) => void;
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.info.mockImplementation((code: string) => {
        if (code === 'A') return new Promise((resolve) => { finishFirst = resolve; });
        return Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null });
    });

    await act(async () => { root = create(createElement(Probe)); });
    expect(state.loading).toBe(true);
    expect(state.items.map((item) => item.contract.code)).toEqual(['B']);

    await act(async () => { finishFirst({ code: 'A', security_type: 'STK', exchange: 'TSE', target_code: null }); });
    expect(state.loading).toBe(false);
    expect(state.items.map((item) => item.contract.code)).toEqual(['A', 'B']);
});

it('shows an available product when the first watchlist contract fails', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) },
    ]);
    mocks.info.mockImplementation(async (code: string) => {
        if (code === 'A') throw new Error('broker unavailable');
        return { code, security_type: 'STK', exchange: 'TSE', target_code: null };
    });

    await act(async () => { root = create(createElement(Probe)); });
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map((item) => [item.contract.code, isExpiredMember(item.contract)])).toEqual([['A', true], ['B', false]]);
    expect(mocks.sync).not.toHaveBeenCalled();
});

it('ends loading and exposes retry after migration sync fails during list switch', async () => {
    await act(async () => { root = create(createElement(Probe)); });
    mocks.info.mockImplementation(async (code: string) => ({
        code: code === '2317' ? '2317.TW' : code,
        security_type: 'STK', exchange: 'TSE', target_code: null,
    }));
    mocks.sync.mockRejectedValueOnce(new Error('server unavailable'));

    await act(async () => { state.setActiveList('second'); });
    expect(state).toMatchObject({ loading: false, loadError: true, activeListId: 'second' });
    expect(state.items.map((item) => item.contract.code)).toEqual(['2317.TW']);
});

it('does not create a truncated server list when legacy migration cannot resolve every contract', async () => {
    data.set('sj-pro-watchlist', JSON.stringify([{ code: 'C', type: 'STK' }]));
    mocks.fetchLists.mockResolvedValue([]);
    vi.useFakeTimers();
    mocks.resolve.mockRejectedValueOnce(new Error('broker unavailable'));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(state).toMatchObject({ loading: false, loadError: true });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(data.get('sj-pro-watchlist')).toContain('C');
});

// A list whose member C fails to load (transient error), on a server that applies adds and removes.
function partlyLoadedServer() {
    const server = { codes: ['A', 'B', 'C'] };
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'first', name: '我的自選', contracts: server.codes.map((code) => ({ code, security_type: 'STK' })) },
        { id: 'second', name: '第二組', contracts: [{ code: 'X', security_type: 'STK' }] },
    ]);
    mocks.info.mockImplementation(async (code: string) => {
        if (code === 'C') throw new Error('broker unavailable');
        return { code, security_type: 'STK', exchange: 'TSE', target_code: null };
    });
    mocks.add.mockImplementation(async (_id: string, contracts: { code: string }[]) => {
        server.codes = [...server.codes, ...contracts.map(({ code }) => code)];
    });
    mocks.remove.mockImplementation(async (_id: string, contracts: { code: string }[]) => {
        server.codes = server.codes.filter((code) => !contracts.some((contract) => contract.code === code));
    });
    mocks.sync.mockImplementation(async (_id: string, contracts: { code: string }[]) => {
        server.codes = contracts.map(({ code }) => code);
    });
    return server;
}

it('adding to a partly loaded list never shrinks it to the new rows or replaces the server list', async () => {
    const server = partlyLoadedServer();
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await state.addSymbol('D'); });
    await act(async () => { await state.addSymbol('E'); });
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(['A', 'B', 'C', 'D', 'E']);

    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    expect(server.codes).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B', 'C', 'D', 'E']);
});

it('a reorder after adding to a partly loaded list keeps the member that failed to load', async () => {
    const server = partlyLoadedServer();
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await state.addSymbol('D'); });
    await act(async () => { await state.addSymbol('E'); });
    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    // A failed pre-save check read is repeated; the saved list is complete.
    mocks.fetchLists.mockRejectedValueOnce(new Error('GET failed'));
    await act(async () => { state.reorderSymbol('E', 'D'); });
    await secondRead();
    expect(server.codes).toEqual(['A', 'B', 'C', 'E', 'D']);
});

it('a double add to a partly loaded list posts once and shows one row', async () => {
    const server = partlyLoadedServer();
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await Promise.all([state.addSymbol('D'), state.addSymbol('D')]); });
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(server.codes).toEqual(['A', 'B', 'C', 'D']);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B', 'C', 'D']);
});

it('removing from a partly loaded list keeps the other rows', async () => {
    const server = partlyLoadedServer();
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await state.removeSymbol('A'); });
    expect(server.codes).toEqual(['B', 'C']);
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(['B', 'C']);

    await act(async () => { state.setActiveList('second'); });
    await act(async () => { state.setActiveList('first'); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B', 'C']);
});

it('renaming a partly loaded list does not invent an empty local copy', async () => {
    const server = partlyLoadedServer();
    mocks.rename.mockImplementation(async (list: { contracts: unknown[] }, name: string) => ({
        ...list, id: 'renamed', name,
    }));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(true); });
    mocks.fetchLists.mockImplementation(async () => [
        { id: 'renamed', name: '新名', contracts: server.codes.map((code) => ({ code, security_type: 'STK' })) },
    ]);
    await act(async () => { await state.addSymbol('D'); });
    expect(state.serverLists[0]?.contracts.map(({ code }) => code)).toEqual(['A', 'B', 'C', 'D']);
});

it('refuses a rename while the list is still loading', async () => {
    mocks.info.mockImplementation((code: string) => code === '2330'
        ? new Promise(() => undefined)
        : Promise.resolve({ code, security_type: 'STK', exchange: 'TSE', target_code: null }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(state.loading).toBe(true);
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(false); });
    expect(mocks.rename).not.toHaveBeenCalled();
});

it('keeps an expired or delisted member (404) as a row that can be reordered and removed', async () => {
    const { primeContract } = await import('../lib/contracts-cache');
    vi.mocked(primeContract).mockClear();
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'B', 'C'].map((code) => ({ code, security_type: 'STK', exchange: 'TSE' })) },
    ]);
    mocks.info.mockImplementation(async (code: string) => {
        if (code === 'C') throw Object.assign(new Error('404 Contract not found: C'), { status: 404 });
        return { code, security_type: 'STK', exchange: 'TSE', target_code: null };
    });
    await act(async () => { root = create(createElement(Probe)); });
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map(({ contract }) => [contract.code, contract.name])).toEqual([
        ['A', undefined], ['B', undefined], ['C', '已到期或下市'],
    ]);
    // The placeholder stays out of the contract cache and the snapshot batch.
    expect(vi.mocked(primeContract).mock.calls.map(([contract]) => contract.code)).not.toContain('C');
    expect(mocks.snapshots.mock.calls.map(([contracts]) => contracts.map(({ code }: { code: string }) => code))).toEqual([['A', 'B']]);

    await act(async () => { state.reorderSymbol('C', 'A'); });
    expect(mocks.sync.mock.calls[0]?.[1].map(({ code }: { code: string }) => code)).toEqual(['C', 'A', 'B']);
    await act(async () => { await state.removeSymbol('C'); });
    expect(mocks.remove.mock.calls[0]?.[1]).toMatchObject([{ code: 'C', security_type: 'STK', exchange: 'TSE' }]);
});

it('never hands out the expired placeholder as the first row, and marks it so the app can skip it', async () => {
    let finishA!: (value: { code: string; security_type: string; exchange: string; target_code: null }) => void;
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['C', 'A'].map((code) => ({ code, security_type: 'STK', exchange: 'TSE' })) },
    ]);
    mocks.info.mockImplementation((code: string) => code === 'C'
        ? Promise.reject(Object.assign(new Error('404 Contract not found: C'), { status: 404 }))
        : new Promise((resolve) => { finishA = resolve; }));
    await act(async () => { root = create(createElement(Probe)); });
    // Only the 404 has answered: nothing is shown yet.
    expect(state).toMatchObject({ loading: true, items: [] });

    await act(async () => { finishA({ code: 'A', security_type: 'STK', exchange: 'TSE', target_code: null }); });
    expect(state.items.map(({ contract }) => [contract.code, isExpiredMember(contract)])).toEqual([['C', true], ['A', false]]);
});

it('does not paste a late snapshot onto a member that turned out expired on reload', async () => {
    mocks.fetchLists.mockResolvedValue([
        { id: 'first', name: '我的自選', contracts: ['A', 'C'].map((code) => ({ code, security_type: 'STK', exchange: 'TSE' })) },
    ]);
    let finishOld!: (snaps: { code: string; close: number }[]) => void;
    mocks.snapshots.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'C']);

    // C is gone by the next read; that read's snapshot batch has only A.
    mocks.info.mockImplementation(async (code: string) => {
        if (code === 'C') throw Object.assign(new Error('404 Contract not found: C'), { status: 404 });
        return { code, security_type: 'STK', exchange: 'TSE', target_code: null };
    });
    await act(async () => { await state.reloadFromServer({ source: 'user' }); });
    const expired = state.items.find(({ contract }) => contract.code === 'C');
    expect(expired && isExpiredMember(expired.contract)).toBe(true);

    // The first read's snapshot answers last, still carrying C.
    await act(async () => { finishOld([{ code: 'A', close: 10 }, { code: 'C', close: 20 }]); });
    expect(state.items.find(({ contract }) => contract.code === 'C')?.snapshot).toBeUndefined();
});

it('stops at once when the API key has no watchlist permission (403)', async () => {
    mocks.fetchLists.mockRejectedValue(Object.assign(new Error("403 Token doesn't have permission"), { status: 403 }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(state).toMatchObject({ loading: false, loadError: true });
    expect(mocks.fetchLists).toHaveBeenCalledTimes(1);
});

it('keeps retrying a server that is warming up, with no wait after the last attempt', async () => {
    vi.useFakeTimers();
    mocks.fetchLists.mockRejectedValue(Object.assign(new Error('503 warming up'), { status: 503 }));
    await act(async () => { root = create(createElement(Probe)); });
    expect(state.loading).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(mocks.fetchLists).toHaveBeenCalledTimes(2);
    // Nine waits of 1.5 s + 1 s per attempt add up to 49.5 s.
    await act(async () => { await vi.advanceTimersByTimeAsync(48_000); });
    expect(mocks.fetchLists).toHaveBeenCalledTimes(10);
    expect(state).toMatchObject({ loading: false, loadError: true });
});

// ---- 開啟時一直讀不到清單：之後自己讀回來 ----

const down = () => Object.assign(new Error('503 NotConnected'), { status: 503 });
const back = [{ id: 'first', name: '我的自選', contracts: [{ code: '2330', security_type: 'STK' }] }];
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const noWrites = () => {
    for (const write of [mocks.create, mocks.sync, mocks.add, mocks.remove, mocks.rename]) expect(write).not.toHaveBeenCalled();
};
const setStream = (status: string) => act(async () => { mocks.stream.status = status; mocks.stream.listeners.forEach((l) => l()); });
/** 開啟後十次都讀不到；回傳之後再讀了幾次 */
async function bootWithoutBroker(answer: () => Promise<unknown> = async () => { throw down(); }) {
    vi.useFakeTimers();
    data.set('sj-pro-active-watchlist', 'first');
    mocks.fetchLists.mockImplementation(answer);
    await act(async () => { root = create(createElement(Probe)); });
    await wait(50_000);
    const reads = mocks.fetchLists.mock.calls.length;
    return () => mocks.fetchLists.mock.calls.length - reads;
}

it('券商之後才連上：不必按重試就讀回清單，只讀取、不寫入', async () => {
    await bootWithoutBroker();
    expect(state).toMatchObject({ loading: false, loadError: true });
    mocks.fetchLists.mockResolvedValue(back);
    await wait(RECOVER_GAPS_MS[0]!);
    expect(state).toMatchObject({ loading: false, loadError: false, activeListId: 'first' });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['2330']);
    noWrites();
    const reads = mocks.fetchLists.mock.calls.length;
    await wait(3_600_000);
    expect(mocks.fetchLists).toHaveBeenCalledTimes(reads);
});

it('一直讀不到：次數有限、一次一個請求，讀取期間錯誤與重試照樣留著', async () => {
    const more = await bootWithoutBroker();
    await wait(RECOVER_GAPS_MS[0]!);
    expect(more()).toBe(1);
    expect(state).toMatchObject({ loading: false, loadError: true });
    await wait(24 * 3_600_000);
    expect(more()).toBe(RECOVER_GAPS_MS.length);
    expect(state).toMatchObject({ loading: false, loadError: true });
    noWrites();
});

it('連線恢復時再讀；斷斷續續時兩次讀取之間有最短間隔', async () => {
    const more = await bootWithoutBroker();
    await wait(24 * 3_600_000);
    const before = more();
    for (let i = 0; i < 20; i++) {
        await setStream('down');
        await setStream('live');
        await wait(100);
    }
    expect(more()).toBe(before + 1);
    mocks.fetchLists.mockResolvedValue(back);
    await setStream('down');
    await setStream('live');
    await wait(RECOVER_MIN_GAP_MS);
    expect(state).toMatchObject({ loadError: false, activeListId: 'first' });
    noWrites();
});

it('商品檔更新（券商重新連上時會收到）：馬上再讀，不必等下一次', async () => {
    const more = await bootWithoutBroker();
    await wait(24 * 3_600_000);
    const before = more();
    mocks.fetchLists.mockResolvedValue(back);
    await act(async () => { mocks.contractEvent?.({ base_changed: true, info_changed: false, security_type: 'STK' }); });
    await wait(300);
    expect(more()).toBeGreaterThan(before);
    expect(state).toMatchObject({ loadError: false, activeListId: 'first' });
});

it('恢復途中讀到空的清單：不採用、不建立預設清單；讀到真的清單才載入', async () => {
    await bootWithoutBroker();
    mocks.fetchLists.mockResolvedValue([]);
    await wait(RECOVER_GAPS_MS[0]! + RECOVER_GAPS_MS[1]!);
    expect(state).toMatchObject({ loadError: true });
    mocks.fetchLists.mockResolvedValue(back);
    await wait(RECOVER_GAPS_MS[2]!);
    expect(state).toMatchObject({ loadError: false, activeListId: 'first' });
    noWrites();
});

it('開啟時伺服器一直回空的清單、之後才有：也會自己讀回來', async () => {
    await bootWithoutBroker(async () => []);
    expect(state).toMatchObject({ loading: false, loadError: false, serverLists: [] });
    mocks.fetchLists.mockResolvedValue(back);
    await wait(RECOVER_GAPS_MS[0]!);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['2330']);
    noWrites();
});

it('自動重讀的途中使用者移除一檔：等移除有結果，不會把它又放回畫面', async () => {
    vi.useFakeTimers();
    data.set('sj-pro-active-watchlist', 'first');
    const list = (...codes: string[]) => [{ id: 'first', name: '我的自選', contracts: codes.map((code) => ({ code, security_type: 'STK' })) }];
    mocks.fetchLists.mockResolvedValue(list('A', 'B'));
    await act(async () => { root = create(createElement(Probe)); });
    await wait(1_000);
    mocks.fetchLists.mockImplementation(async () => { throw down(); });
    await act(async () => { state.retryLoad(); });
    await wait(50_000);
    expect(state).toMatchObject({ loading: false, loadError: true });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B']);
    // 自動重讀開始、還沒有回應
    let answer!: (lists: unknown) => void;
    mocks.fetchLists.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await wait(RECOVER_GAPS_MS[0]!);
    expect(answer).toBeTypeOf('function');
    let removed!: (value: unknown) => void;
    mocks.remove.mockImplementationOnce(() => new Promise((resolve) => { removed = resolve; }));
    let removing!: Promise<unknown>;
    await act(async () => { removing = Promise.resolve(state.removeSymbol('A')); });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    const reads = mocks.fetchLists.mock.calls.length;
    mocks.fetchLists.mockResolvedValue(list('A', 'B'));
    await act(async () => { answer(list('A', 'B')); });
    await wait(1_000);
    expect(mocks.fetchLists).toHaveBeenCalledTimes(reads);
    mocks.fetchLists.mockResolvedValue(list('B'));
    await act(async () => { removed(list('B')[0]); await removing; });
    await wait(1_000);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B']);
    await wait(RECOVER_GAPS_MS[1]!);
    expect(state).toMatchObject({ loadError: false });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B']);
});

it('沒有權限（403）或存順序失敗：不自動重讀，要由使用者重試', async () => {
    const more = await bootWithoutBroker(async () => { throw Object.assign(new Error('403'), { status: 403 }); });
    await wait(3_600_000);
    expect(more()).toBe(0);
    await act(async () => { root?.unmount(); });

    mocks.fetchLists.mockReset().mockResolvedValue([{ id: 'first', name: '我的自選', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) }]);
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    await act(async () => { root = create(createElement(Probe)); });
    mocks.fetchLists.mockRejectedValue(down());
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await wait(5_000);
    expect(state.loadError).toBe(true);
    const reads = mocks.fetchLists.mock.calls.length;
    await wait(3_600_000);
    expect(mocks.fetchLists).toHaveBeenCalledTimes(reads);
});

it('lands on the renamed list and keeps the old one listed when its delete failed', async () => {
    const { notify } = await import('../lib/trade');
    const oldList = { id: 'first', name: '舊名', contracts: [{ code: 'A', security_type: 'STK' }] };
    let server = [oldList];
    mocks.fetchLists.mockImplementation(async () => server);
    mocks.rename.mockImplementation(async (list: typeof oldList, name: string) => {
        const created = { ...list, id: 'renamed', name };
        server = [oldList, created];
        // the follow-up GET fails: the kept old list must come from the local apply
        mocks.fetchLists.mockRejectedValueOnce(new Error('offline'));
        return { ...created, oldDeleted: false };
    });
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { expect(await state.renameCurrentList('新名')).toBe(true); });
    expect(state.activeListId).toBe('renamed');
    expect(state.serverLists.map((list) => list.id)).toEqual(['first', 'renamed']);
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A']);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: '已重新命名，舊清單未刪除' }));
    // later reads still return the old list: it must stay listed
    await act(async () => { await state.reloadFromServer(); });
    expect(state.serverLists.map((list) => list.id)).toEqual(['first', 'renamed']);
});

it('a contract event does not make a failed save look saved; 重試 reads the server order', async () => {
    const lists = [{ id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) }];
    mocks.fetchLists.mockResolvedValueOnce(lists).mockRejectedValue(new Error('offline'));
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await secondRead();
    expect(state).toMatchObject({ loading: false, loadError: true });
    vi.useFakeTimers();
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(state).toMatchObject({ loading: false, loadError: true });
    const saves = mocks.sync.mock.calls.length;
    await act(async () => { state.reorderSymbol('B', 'A'); });
    expect(mocks.sync.mock.calls.length).toBe(saves);
    mocks.fetchLists.mockReset().mockResolvedValue(lists);
    await act(async () => { state.retryLoad(); await vi.advanceTimersByTimeAsync(300); });
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B']);
});

it('a contract event after a failed 重試 shows the last server order, not the unsaved one', async () => {
    const lists = [{ id: 'first', name: '一', contracts: ['A', 'B'].map((code) => ({ code, security_type: 'STK' })) }];
    mocks.fetchLists.mockResolvedValueOnce(lists).mockRejectedValue(new Error('offline'));
    mocks.sync.mockRejectedValue(new Error('PUT failed'));
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { state.reorderSymbol('A', 'B'); });
    await secondRead();
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['B', 'A']);
    vi.useFakeTimers();
    await act(async () => { state.retryLoad(); });
    // 開機讀取會間隔重試，全部失敗後才停
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(state).toMatchObject({ loading: false, loadError: true });
    await act(async () => {
        mocks.contractEvent?.({ base_changed: false, info_changed: true, security_type: 'STK' });
        await vi.advanceTimersByTimeAsync(300);
    });
    expect(state.items.map(({ contract }) => contract.code)).toEqual(['A', 'B']);
});
