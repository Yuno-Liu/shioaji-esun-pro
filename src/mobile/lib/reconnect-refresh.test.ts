// 重新連線後先讀委託與持倉，再重讀商品；讀不完也不會一直等
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ loading: false, listeners: new Set<() => void>(), wait: null as null | (() => Promise<void>) }));
vi.mock('../../lib/stream', () => ({ setReconnectRefreshWait: (wait: () => Promise<void>) => { m.wait = wait; } }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => ({ loading: m.loading }),
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));
const server = vi.hoisted(() => ({ simulation: true as boolean | undefined, listeners: new Set<() => void>() }));
vi.mock('../../lib/server-info-store', () => ({
    knownServerInfo: () => (server.simulation === undefined ? undefined : { simulation: server.simulation }),
    subscribeServerInfo: (l: () => void) => { server.listeners.add(l); return () => { server.listeners.delete(l); }; },
}));
const gate = vi.hoisted(() => ({ state: 'ready', listeners: new Set<() => void>() }));
vi.mock('./resume-gate-runtime', () => ({
    getResumeGate: () => ({ state: gate.state }),
    subscribeResumeGate: (l: () => void) => { gate.listeners.add(l); return () => { gate.listeners.delete(l); }; },
}));

import { MAX_WAIT_MS, READS_START_MS, startReconnectRefresh } from './reconnect-refresh';

const done = vi.fn();
beforeEach(() => {
    vi.useFakeTimers();
    done.mockReset();
    m.loading = false;
    gate.state = 'ready';
    server.simulation = true;
    startReconnectRefresh();
});
afterEach(() => { vi.useRealTimers(); });
const open = () => { void m.wait!().then(done); };

it('等 ResumeGate 同步與 lib 的讀取都結束', async () => {
    gate.state = 'resyncing';
    open();
    m.loading = true;
    await vi.advanceTimersByTimeAsync(1_000);
    gate.state = 'ready';
    gate.listeners.forEach(l => l());
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled(); // 持倉還在讀
    m.loading = false;
    m.listeners.forEach(l => l());
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
    expect(m.listeners.size + gate.listeners.size + server.listeners.size).toBe(0);
});

it('沒有要讀的：很快就繼續；一直讀不完：最多等 MAX_WAIT_MS', async () => {
    open();
    await vi.advanceTimersByTimeAsync(READS_START_MS);
    expect(done).toHaveBeenCalledOnce();
    m.loading = true;
    open();
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS - 1);
    expect(done).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledTimes(2);
    expect(m.listeners.size + gate.listeners.size + server.listeners.size).toBe(0);
});

it('前景中斷線再連上、/info 很慢：知道伺服器模式、委託與持倉讀完後才繼續', async () => {
    server.simulation = undefined; // 連線時 lib 清掉模式；ResumeGate 沒有同步
    open();
    await vi.advanceTimersByTimeAsync(READS_START_MS * 5);
    expect(done).not.toHaveBeenCalled();
    server.simulation = true;
    server.listeners.forEach(l => l());
    await vi.advanceTimersByTimeAsync(READS_START_MS / 2);
    m.loading = true; // 得知模式後 lib 才開始讀
    m.listeners.forEach(l => l());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).not.toHaveBeenCalled();
    m.loading = false;
    m.listeners.forEach(l => l());
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
    expect(m.listeners.size + gate.listeners.size + server.listeners.size).toBe(0);
});

it('一直不知道伺服器模式：最多等 MAX_WAIT_MS', async () => {
    server.simulation = undefined;
    open();
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(done).toHaveBeenCalledOnce();
});
