// 接點：真正的觸價引擎經 exit-guard 檢查。沒有引擎時照常建立；有衝突時不建立並通知原因；刪除與暫停不受影響。券商 I/O 全部 mock。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../lib/types/portfolio';

const S1: Account = { account_type: 'S', broker_id: '9A95', account_id: '0012345', person_id: '', signed: true, username: '' };
const TSMC = { code: '2330', target_code: null, security_type: 'STK', exchange: 'TSE' };
const ENV = '|simulation';
const m = vi.hoisted(() => ({ notify: vi.fn(), place: vi.fn(), lease: vi.fn(), tauri: false, main: true }));

vi.mock('../../lib/runtime', () => ({ getApiBase: () => '', get isTauri() { return m.tauri; } }));
vi.mock('../../lib/stream', () => ({
    getStreamStatus: () => 'live', subscribeStatusStore: () => () => undefined, onOrderEvent: () => () => undefined, onAnyTick: () => () => undefined,
    onOddLotTick: () => () => undefined, onAnyBidAsk: () => () => undefined, onStreamEvent: () => () => undefined,
}));
vi.mock('../../lib/account-store', () => ({ getAccountState: () => ({ accounts: [S1], selectedStock: S1, selectedFutures: null }) }));
vi.mock('../../lib/trade', () => ({ notify: m.notify, placeQuickOrder: m.place }));
vi.mock('../../lib/contracts-cache', () => ({ ensureContract: async () => TSMC, getCachedContract: () => undefined }));
vi.mock('../../lib/quote-ownership', () => ({ retainQuote: () => () => undefined, pinQuote: () => () => undefined }));
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => ({ positions: [], trades: [], queries: { positions: { updatedAt: null, needsReconcile: false, error: null } } }),
}));
vi.mock('../../lib/shioaji', () => ({ fetchTrades: vi.fn(async () => []) }));
vi.mock('../../lib/protection-env', () => {
    const envBase = (env: string) => env.slice(0, env.lastIndexOf('|'));
    return {
        currentProtectionEnv: () => '|simulation', refreshProtectionEnv: async () => undefined, onProtectionEnvChange: () => () => undefined,
        envBase, reportEnvMatches: (env: string, base: string) => envBase(env) === base, watchProtectionEnv: () => undefined,
    };
});
vi.mock('../../lib/bracket', () => ({ getBrackets: () => [] }));
vi.mock('../../lib/risk', () => ({ getRiskSettings: () => ({ locked: false }), dailyLossLimitReached: () => false, getDailyPnlKnown: () => true, subscribeRiskSettings: () => () => undefined, checkOrderAllowed: () => null }));
vi.mock('./api', () => ({ condApi: { lease: m.lease, pauseAll: vi.fn() } }));

let engine: typeof import('../../lib/trigger-engine');
let link: typeof import('./engine-link');
let key: typeof import('./account-key');
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); await vi.advanceTimersByTimeAsync(0); };

beforeEach(async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 2, 0) });
    vi.resetModules();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal('location', { search: '' });
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('navigator', {});
    m.tauri = false;
    for (const f of [m.notify, m.place, m.lease]) f.mockReset();
    engine = await import('../../lib/trigger-engine');
    link = await import('./engine-link');
    key = await import('./account-key');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const boot = async () => { engine.startTriggerEngine(); await flush(); };
const addStop = (over: Record<string, unknown> = {}) =>
    engine.addTrigger({ code: '2330', condition: 'below', price: 900, action: 'Sell', quantity: 1, kind: 'stop', ...over }, TSMC as never);
const exitOnEngine = () => ({ env: 'simulation' as const, accountKey: key.condAccountKey(S1), code: '2330', cond: 'Cash' as const, exitSide: 'Sell' as const });
const setList = (taken: boolean) => link.recordEngineList({ requestedAt: Date.now(), watched: [], engineExits: taken ? [exitOnEngine()] : [], conflicts: [], pausedAll: false, safeMode: false });

describe('觸價引擎的指令入口', () => {
    it('沒有引擎：新增、修改、恢復都照常', async () => {
        await boot();
        const t = await addStop();
        expect(t).not.toBeNull();
        await engine.modifyTrigger(t!.id, { quantity: 5, price: 880 });
        await engine.setTriggerPaused(t!.id, true);
        await engine.setTriggerPaused(t!.id, false);
        expect(engine.getTriggers()).toMatchObject([{ quantity: 5, price: 880, env: ENV }]);
        expect(m.notify.mock.calls.every(([n]) => (n as { kind: string }).kind !== 'err')).toBe(true);
    });

    it('有衝突：不建立、清單不變、通知原因；既有的仍可暫停與刪除', async () => {
        await boot();
        const t = await addStop();
        setList(true);
        expect(await addStop({ price: 850 })).toBeNull();
        expect(await engine.addTriggerGroup([
            { code: '2330', condition: 'below', price: 850, action: 'Sell', quantity: 1, kind: 'stop', group: 'g' },
            { code: '2330', condition: 'above', price: 999, action: 'Sell', quantity: 1, kind: 'take', group: 'g' },
        ], TSMC as never)).toBeNull();
        expect(await engine.addChartExit({ code: '2330', condition: 'below', price: 850, action: 'Sell', quantity: 1, kind: 'stop' }, TSMC as never)).toBeNull();
        expect(engine.getTriggers()).toHaveLength(1);
        expect(m.notify.mock.calls.filter(([n]) => (n as { kind: string }).kind === 'err').map(([n]) => (n as { body: string }).body))
            .toEqual(Array(3).fill(expect.stringContaining('伺服器條件單已有 2330')));
        await expect(engine.modifyTrigger(t!.id, { quantity: 2 })).rejects.toThrow('伺服器條件單');
        await engine.setTriggerPaused(t!.id, true);
        await expect(engine.setTriggerPaused(t!.id, false)).rejects.toThrow('伺服器條件單');
        await engine.removeTriggerStrict(t!.id);
        expect(engine.getTriggers()).toHaveLength(0);
        expect(m.place).not.toHaveBeenCalled();
    });

    it('引擎停止 90 秒後：新增、恢復停損都照常，不必重新整理', async () => {
        await boot();
        setList(true);
        expect(await addStop()).toBeNull();
        await vi.advanceTimersByTimeAsync(90_001);
        const t = await addStop();
        expect(t).not.toBeNull();
        await engine.setTriggerPaused(t!.id, true);
        await engine.setTriggerPaused(t!.id, false);
        expect(engine.getTriggers()).toMatchObject([{ price: 900 }]);
        expect(engine.getTriggers()[0]!.paused).toBeFalsy();
    });
});

describe('startCondDesktop', () => {
    const start = async () => { (await import('./desktop')).startCondDesktop(); };

    it('成為執行視窗後才上報；新增停損一秒內上報，30 秒續租', async () => {
        m.lease.mockResolvedValue({ ok: true, value: { leaseUntil: 0, watched: [], engineExits: [], conflicts: [], pausedAll: false, safeMode: false } });
        await start();
        await vi.advanceTimersByTimeAsync(5000);
        expect(m.lease).not.toHaveBeenCalled();
        await boot();
        expect(m.lease).toHaveBeenCalledTimes(1);
        expect(m.lease.mock.calls[0]![0].exits).toEqual([]);
        await addStop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(m.lease).toHaveBeenCalledTimes(2);
        expect(m.lease.mock.calls[1]![0].exits).toMatchObject([{ source: 'trigger', code: '2330', side: 'Sell' }]);
        await engine.removeTriggerStrict(engine.getTriggers()[0]!.id);
        await vi.advanceTimersByTimeAsync(1000);
        expect(m.lease.mock.calls[2]![0].exits).toEqual([]);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(m.lease).toHaveBeenCalledTimes(4);
    });

    it('原生桌面 App：完全不啟動', async () => {
        m.tauri = true;
        await boot();
        await start();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(m.lease).not.toHaveBeenCalled();
    });
});
