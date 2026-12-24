// 重新連線時，商品快取與自選清單要的是同一批商品：每一檔只讀一次（fork）
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Listener = (event: { action: string; base_changed: boolean; info_changed: boolean; security_type: string | null }) => void;
const m = vi.hoisted(() => ({ info: vi.fn(), base: vi.fn(), snapshots: vi.fn(), listeners: new Set<unknown>(), reference: 100 }));
const MEMBERS = [
    { code: '2330', security_type: 'STK', exchange: 'TSE' },
    { code: 'TXFR1', security_type: 'FUT', exchange: 'TAIFEX' },
    { code: '03001P', security_type: 'WRT', exchange: 'TSE' },
    { code: 'GONE', security_type: 'FUT', exchange: 'TAIFEX' },
];
vi.mock('./shioaji', () => ({
    fetchWatchlists: async () => [{ id: 'first', name: '我的自選', contracts: MEMBERS }],
    resolveContract: m.base, fetchContractInfo: m.info, fetchSnapshots: m.snapshots,
}));
vi.mock('./stream', () => ({ registerCodeAlias: vi.fn(), onContractEvent: (l: unknown) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; } }));
vi.mock('./tick-bands', () => ({ prefetchTickBands: vi.fn() }));
vi.mock('./trade', () => ({ notify: vi.fn() }));

import { useWatchlist } from '../hooks/use-watchlist';
import { getCachedContract, primeContract } from './contracts-cache';
import { startContractRefresh } from './contract-refresh';
import type { ContractInfo } from './types/contract';

const contract = (code: string, security_type: string) => ({
    code, security_type, exchange: 'TSE', target_code: null, name: `${code} 名稱`, reference: m.reference, limit_up: 0, limit_down: 0, update_date: '2026-12-24',
});
let state!: ReturnType<typeof useWatchlist>;
let root: ReactTestRenderer;
let stop: () => void;
function Probe() { state = useWatchlist(); return null; }

beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
    vi.useFakeTimers();
    m.reference = 100;
    m.snapshots.mockReset().mockImplementation(async (asked: { code: string }[]) => asked.map(({ code }) => ({ code, close: m.reference, datetime: '2026-12-24T09:00:00' })));
    m.info.mockReset().mockImplementation(async (code: string, type: string) => {
        await new Promise(resolve => setTimeout(resolve, 50)); // 網路來回
        if (code === 'GONE') throw Object.assign(new Error('404'), { status: 404 });
        return contract(code, type);
    });
    m.base.mockReset().mockImplementation(async (code: string, type: string) => {
        await new Promise(resolve => setTimeout(resolve, 50));
        return contract(code, type);
    });
    stop = startContractRefresh(); // 和 start.ts、main.tsx 一樣，在畫面掛載前啟動
    await act(async () => { root = create(createElement(Probe)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); }); // 第一次載入完成
});
afterEach(async () => {
    await act(async () => { root.unmount(); });
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('重新連線：自選與快取共用同一次讀取，每檔一次；新資料、失效的成員都照樣更新', async () => {
    primeContract(contract('OTHER', 'STK') as unknown as ContractInfo); // 只在快取裡的商品
    m.info.mockClear(); m.base.mockClear(); m.snapshots.mockClear();
    m.reference = 200;
    await act(async () => {
        for (const listener of m.listeners) (listener as Listener)({ action: 'RECONNECT', base_changed: true, info_changed: true, security_type: null });
        await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(m.info.mock.calls.map(([code]) => code).sort()).toEqual(['2330', 'GONE', 'OTHER', 'TXFR1']);
    expect(m.base.mock.calls).toEqual([['03001P', 'WRT']]);
    expect(state).toMatchObject({ loading: false, loadError: false });
    expect(state.items.map(i => [i.contract.code, i.contract.reference])).toEqual([['2330', 200], ['TXFR1', 200], ['03001P', 200], ['GONE', 0]]);
    expect(getCachedContract('OTHER')!.reference).toBe(200);
    expect(m.snapshots).toHaveBeenCalledTimes(1); // 價格也重查一次
});
