// 條件單輪詢：間隔、隱藏停止、回前景立即讀、rev、過期標示、寫入後套用、沒有部署時不重試
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CondFailure, CondResult } from './api';

const m = vi.hoisted(() => ({
    seen: true,
    status: vi.fn(),
    plans: vi.fn(),
    pausedAll: vi.fn(),
}));
vi.mock('./api', () => ({ condApi: { status: m.status, plans: m.plans } }));
vi.mock('./engine-link', () => ({ engineSeen: () => m.seen, notePausedAll: m.pausedAll }));

import { applyPlanView, COND_POLL_MS, COND_STALE_MS, condNow, getCondSnapshot, refreshCond, resetCondStoreForTest, startCondPolling, subscribeCond } from './store';

let visibility: 'visible' | 'hidden' = 'visible';
let onChange: (() => void) | null = null;
const setVisibility = (v: typeof visibility) => { visibility = v; onChange?.(); };

const ok = <T,>(value: T): CondResult<T> => ({ ok: true, value });
const down: CondFailure = { kind: 'unreachable', cause: 'gateway', status: 502 };
const view = (id: string, status: string, rev = 1) => ({ plan: { id, status, rev }, leaves: [], intents: [], cancels: [] }) as never;
const statusBody = (rev: number, attention = 0, over: object = {}) => ({ rev, attention, now: Date.now(), pausedAll: { on: false }, ...over }) as never;
let server: { rev: number; attention: number; plans: unknown[] };
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.stubGlobal('document', {
        get visibilityState() { return visibility; },
        addEventListener: (_: string, l: () => void) => { onChange = l; },
        removeEventListener: () => { onChange = null; },
    });
    m.seen = true;
    server = { rev: 1, attention: 0, plans: [view('a', 'armed')] };
    m.status.mockReset().mockImplementation(async () => ok(statusBody(server.rev, server.attention)));
    m.plans.mockReset().mockImplementation(async (rev?: number) => ok({ rev: server.rev, plans: rev === server.rev ? null : server.plans }));
    resetCondStoreForTest();
});
afterEach(() => {
    resetCondStoreForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('輪詢', () => {
    it('條件單頁：立即讀、每 5 秒一次；帶 rev，沒變動時保留清單；停止後不再讀', async () => {
        const stop = startCondPolling('page');
        await flush();
        expect(getCondSnapshot()).toMatchObject({ connection: 'ok', stale: false, failure: null });
        const first = getCondSnapshot().plans;
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.page);
        expect(m.plans.mock.calls.map(c => c[0])).toEqual([undefined, 1]);
        expect(getCondSnapshot().plans).toBe(first);
        stop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(m.status).toHaveBeenCalledTimes(2);
    });

    it('其他頁：每 15 秒、rev 沒變不讀清單；沒有未結束的條件就停止', async () => {
        startCondPolling('background');
        await flush();
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.background);
        expect(m.status).toHaveBeenCalledTimes(2);
        expect(m.plans).toHaveBeenCalledTimes(1);
        server = { rev: 2, attention: 0, plans: [view('a', 'done', 2)] };
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.background);
        expect(m.plans).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(m.status).toHaveBeenCalledTimes(3);
    });

    it('隱藏時停止並取消讀取；回前景先標示過期並立即讀', async () => {
        startCondPolling('page');
        await flush();
        setVisibility('hidden');
        await vi.advanceTimersByTimeAsync(COND_STALE_MS.page + 60_000);
        expect(m.status).toHaveBeenCalledTimes(1);
        expect(getCondSnapshot().stale).toBe(true);
        setVisibility('visible');
        expect(m.status).toHaveBeenCalledTimes(2);
        expect(getCondSnapshot().stale).toBe(true);
        await flush();
        expect(getCondSnapshot().stale).toBe(false);
    });

    it('讀取卡住超過時限：清單標示過期', async () => {
        startCondPolling('page');
        await flush();
        m.status.mockImplementation(() => new Promise(() => undefined));
        await vi.advanceTimersByTimeAsync(COND_STALE_MS.page);
        expect(getCondSnapshot()).toMatchObject({ stale: true, connection: 'ok' });
    });
});

describe('失敗', () => {
    it('保留上次清單與時間、標示過期；恢復後讀完整清單', async () => {
        startCondPolling('page');
        await flush();
        const { plans, dataAt } = getCondSnapshot();
        m.status.mockResolvedValueOnce({ ok: false, failure: down });
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.page);
        expect(getCondSnapshot()).toMatchObject({ connection: 'unreachable', stale: true, failure: down, dataAt });
        expect(getCondSnapshot().plans).toBe(plans);
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.page);
        expect(m.plans.mock.calls.at(-1)![0]).toBeUndefined();
        expect(getCondSnapshot()).toMatchObject({ connection: 'ok', stale: false, failure: null });
    });

    it('引擎拒絕讀取與連不到分開', async () => {
        const failure: CondFailure = { kind: 'rejected', code: 'FORBIDDEN', status: 403, message: '沒有權限' };
        m.status.mockResolvedValue({ ok: false, failure });
        startCondPolling('page');
        await flush();
        expect(getCondSnapshot()).toMatchObject({ connection: 'rejected', failure });
    });

    it('沒有部署引擎：背景不重試、回前景也不重打；條件單頁拉長間隔', async () => {
        m.seen = false;
        const failure: CondFailure = { kind: 'unreachable', cause: 'notDeployed', status: 404 };
        m.status.mockResolvedValue({ ok: false, failure });
        m.plans.mockResolvedValue({ ok: false, failure });
        const stop = startCondPolling('background');
        await flush();
        await vi.advanceTimersByTimeAsync(60_000);
        setVisibility('hidden');
        setVisibility('visible');
        stop();
        startCondPolling('background');
        await flush();
        expect(m.status).toHaveBeenCalledTimes(1);
        expect(getCondSnapshot()).toMatchObject({ deployed: false, connection: 'unreachable', plans: null });
        startCondPolling('page');
        await flush();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(m.status.mock.calls.length).toBeLessThan(15);
    });
});

it('用伺服器時間校正手機時鐘；讀到之前用手機的時間', async () => {
    expect(condNow()).toBe(Date.now());
    m.status.mockImplementation(async () => ok(statusBody(1, 0, { now: Date.now() + 300_000 })));
    startCondPolling('page');
    await flush();
    expect(condNow() - Date.now()).toBe(300_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(condNow() - Date.now()).toBe(300_000);
});

it('把引擎的全部暫停狀態告訴鎖單連動', async () => {
    m.status.mockImplementation(async () => ok(statusBody(1, 0, { pausedAll: { on: true } })));
    const at = Date.now();
    startCondPolling('page');
    await flush();
    expect(m.pausedAll).toHaveBeenLastCalledWith(true, at);
});

describe('寫入之後', () => {
    it('套用回傳的 PlanView；較舊的 rev 不蓋掉', async () => {
        startCondPolling('page');
        await flush();
        const cancels = [{ key: 'c' }];
        applyPlanView({ ...(view('a', 'paused', 5) as object), cancels } as never);
        expect(getCondSnapshot().plans![0]!.cancels).toBe(cancels);
        expect(getCondSnapshot().plans![0]!.plan.status).toBe('paused');
        applyPlanView(view('a', 'armed', 4));
        expect(getCondSnapshot().plans![0]!.plan.status).toBe('paused');
    });

    it('套用之前就送出的讀取不會蓋回舊清單，會再讀一次', async () => {
        startCondPolling('page');
        await flush();
        server = { rev: 2, attention: 0, plans: [view('a', 'armed', 1)] };
        let answer!: (v: unknown) => void;
        m.plans.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        await vi.advanceTimersByTimeAsync(COND_POLL_MS.page);
        applyPlanView(view('a', 'cancelled', 2));
        answer(ok({ rev: 2, plans: [view('a', 'armed', 1)] }));
        server = { rev: 3, attention: 0, plans: [view('a', 'cancelled', 2)] };
        await flush();
        expect(getCondSnapshot().plans![0]!.plan.status).toBe('cancelled');
        expect(m.plans).toHaveBeenCalledTimes(3);
    });

    it('refreshCond：取消進行中的讀取，回傳呼叫之後的資料；沒有畫面在用也能讀', async () => {
        const seen: boolean[] = [];
        subscribeCond(() => seen.push(getCondSnapshot().stale));
        m.status.mockImplementationOnce(() => new Promise(() => undefined));
        startCondPolling('page');
        const s = await refreshCond();
        expect(s).toMatchObject({ connection: 'ok', stale: false });
        expect(seen.at(-1)).toBe(false);
    });
});
