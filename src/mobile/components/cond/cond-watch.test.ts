// 背景讀取發布的數字：待處理、各商品未結束筆數；連不到時標示未知；重複啟動只有一份
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ status: vi.fn(), plans: vi.fn() }));
const link = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../../../cond/client/api', async original => ({ ...await original<typeof import('../../../cond/client/api')>(), condApi: api }));
vi.mock('./cond-link', () => ({ publishCondLink: link.publish }));

import { noteEngineContact, resetEngineLinkForTest } from '../../../cond/client/engine-link';
import { resetCondStoreForTest } from '../../../cond/client/store';
import { fail, NOW, ok, status, unreachable, view } from './cond-test-data';
import { startCondWatch } from './cond-watch';

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    resetEngineLinkForTest();
    noteEngineContact(NOW);
});
afterEach(() => { resetCondStoreForTest(); vi.useRealTimers(); });

it('發布、未知、停止', async () => {
    api.status.mockImplementation(async () => ok(status({ attention: 1 })));
    api.plans.mockImplementation(async () => ok({ rev: 7, plans: [view({ id: 'a' }), view({ id: 'b', status: 'needsConfirm' }), view({ id: 'c', status: 'done' })] }));
    const stop = startCondWatch();
    expect(startCondWatch()).toBe(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 1, unknown: false, counts: { 2330: { watching: 1, other: 1 } } });
    expect(api.status).toHaveBeenCalledTimes(1);
    api.status.mockImplementation(async () => ok(status({ attention: 1, ready: false })));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 1, unknown: false, counts: { 2330: { watching: 0, other: 2 } } });
    api.status.mockResolvedValue(fail(unreachable));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(link.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attention: 0, unknown: true }));
    stop();
    const calls = api.status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.status).toHaveBeenCalledTimes(calls);
});
