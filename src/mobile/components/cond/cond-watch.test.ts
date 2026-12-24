// 背景讀取發布的數字：待處理、各商品未結束筆數；連不到時標示未知；重複啟動只有一份
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ status: vi.fn(), plans: vi.fn() }));
const link = vi.hoisted(() => ({ publish: vi.fn() }));
vi.mock('../../../cond/client/api', async original => ({ ...await original<typeof import('../../../cond/client/api')>(), condApi: api }));
vi.mock('./cond-link', () => ({ publishCondLink: link.publish }));

import { hasKnownOpenPlans, noteEngineContact, noteOpenPlans, resetEngineLinkForTest } from '../../../cond/client/engine-link';
import { resetCondStoreForTest } from '../../../cond/client/store';
import { fail, NOW, ok, status, unreachable, view } from './cond-test-data';
import { startCondWatch } from './cond-watch';

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    link.publish.mockReset();
    api.status.mockReset();
    api.plans.mockReset();
    resetEngineLinkForTest();
    noteEngineContact(NOW);
});
afterEach(() => { noteOpenPlans(null); resetCondStoreForTest(); vi.useRealTimers(); });

it('沒有未結束的條件：連不到或安全模式都不標成沒有監看', async () => {
    api.status.mockImplementation(async () => ok(status({ safeMode: true })));
    api.plans.mockImplementation(async () => ok({ rev: 7, plans: [view({ status: 'done' })] }));
    const stop = startCondWatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 0, unknown: false, unwatched: false, counts: {} });
    expect(hasKnownOpenPlans(NOW)).toBe(false);
    stop();
});

it('安全模式且有未結束的條件：標成沒有監看，並記下最晚的有效期限', async () => {
    api.status.mockImplementation(async () => ok(status({ safeMode: true })));
    api.plans.mockImplementation(async () => ok({ rev: 7, plans: [view(), view({ id: 'b', validity: { kind: 'date', endAt: NOW + 86_400_000, session: 'day' } })] }));
    const stop = startCondWatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).toHaveBeenLastCalledWith(expect.objectContaining({ unknown: false, unwatched: true }));
    expect(hasKnownOpenPlans(NOW + 86_399_000)).toBe(true);
    expect(hasKnownOpenPlans(NOW + 86_401_000)).toBe(false);
    stop();
});

it('重新整理後一開始就連不到：依上次記下的條件標示；第一次讀完前不發布', async () => {
    noteOpenPlans(NOW + 86_400_000);
    let answer!: (v: unknown) => void;
    api.status.mockImplementation(() => new Promise(r => { answer = r; }));
    const stop = startCondWatch();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).not.toHaveBeenCalled();
    answer(fail(unreachable));
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 0, unknown: true, unwatched: true, counts: {} });
    stop();
});

it('發布、未知、停止', async () => {
    api.status.mockImplementation(async () => ok(status({ attention: 1 })));
    api.plans.mockImplementation(async () => ok({ rev: 7, plans: [view({ id: 'a' }), view({ id: 'b', status: 'needsConfirm' }), view({ id: 'c', status: 'done' })] }));
    const stop = startCondWatch();
    expect(startCondWatch()).toBe(stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 1, unknown: false, unwatched: false, counts: { 2330: { watching: 1, other: 1 } } });
    expect(api.status).toHaveBeenCalledTimes(1);
    api.status.mockImplementation(async () => ok(status({ attention: 1, ready: false })));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(link.publish).toHaveBeenLastCalledWith({ attention: 1, unknown: false, unwatched: true, counts: { 2330: { watching: 0, other: 2 } } });
    api.status.mockResolvedValue(fail(unreachable));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(link.publish).toHaveBeenLastCalledWith(expect.objectContaining({ attention: 0, unknown: true, unwatched: true }));
    stop();
    const calls = api.status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.status).toHaveBeenCalledTimes(calls);
});
