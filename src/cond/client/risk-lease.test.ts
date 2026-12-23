// 鎖單連動（立即暫停、失敗重試、解鎖不恢復、重新整理補做）與續租（內容、間隔、沒有部署時不打擾）
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CondFailure } from './api';
import type { BrowserExit } from '../core/model';

const m = vi.hoisted(() => ({
    locked: false,
    lossLimit: false,
    pnlKnown: true,
    risk: new Set<() => void>(),
    pauseAll: vi.fn(),
    lease: vi.fn(),
    store: new Map<string, string>(),
    visibility: 'visible' as 'visible' | 'hidden',
    onVisibility: null as (() => void) | null,
    onOnline: null as (() => void) | null,
}));
vi.mock('../../lib/risk', () => ({
    getRiskSettings: () => ({ locked: m.locked, enabled: true, maxDailyLoss: 1000 }),
    dailyLossLimitReached: () => m.lossLimit,
    getDailyPnlKnown: () => m.pnlKnown,
    subscribeRiskSettings: (l: () => void) => { m.risk.add(l); return () => m.risk.delete(l); },
}));
vi.mock('./api', () => ({ condApi: { pauseAll: m.pauseAll, lease: m.lease } }));

type Mod = typeof import('./risk-lease');
let mod: Mod;
let link: typeof import('./engine-link');
const notice = vi.fn();
const down: CondFailure = { kind: 'unknownOutcome', cause: 'gateway', status: 502 };
const absent: CondFailure = { kind: 'unreachable', cause: 'notDeployed', status: 404 };
const paused = (n: number, already: string[] = []) => ({ ok: true, value: { rev: 1, paused: n, alreadyDispatched: already } });
const lease = (pausedAll: boolean, safeMode = false) => ({ ok: true, value: { leaseUntil: 0, watched: [], engineExits: [], conflicts: [], pausedAll, safeMode } });
const leased = lease(false);
const flush = () => vi.advanceTimersByTimeAsync(0);
const setLocked = async (v: boolean) => { m.locked = v; for (const l of [...m.risk]) l(); await flush(); };
const seen = () => m.store.set('sj-cond-engine-seen', String(Date.now()));

/** 重新載入頁面：保留 localStorage */
async function load() {
    vi.resetModules();
    m.risk.clear();
    m.onVisibility = null;
    m.onOnline = null;
    mod = await import('./risk-lease');
    link = await import('./engine-link');
}

beforeEach(async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 2, 0) });
    m.store = new Map();
    m.locked = false;
    m.lossLimit = false;
    m.pnlKnown = true;
    m.visibility = 'visible';
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => m.store.get(k) ?? null,
        setItem: (k: string, v: string) => { m.store.set(k, v); },
        removeItem: (k: string) => { m.store.delete(k); },
    });
    vi.stubGlobal('document', { get visibilityState() { return m.visibility; }, addEventListener: (_: string, l: () => void) => { m.onVisibility = l; } });
    vi.stubGlobal('window', { addEventListener: (_: string, l: () => void) => { m.onOnline = l; } });
    m.pauseAll.mockReset().mockResolvedValue(paused(3));
    m.lease.mockReset().mockResolvedValue(leased);
    notice.mockReset();
    await load();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('鎖單 → 暫停伺服器條件單', () => {
    it('立即呼叫 pause-all，顯示筆數；來不及攔下的另外列出；解鎖不恢復', async () => {
        seen();
        await load();
        mod.startLockPause({ notice });
        expect(m.pauseAll).not.toHaveBeenCalled();
        m.pauseAll.mockResolvedValue(paused(3, ['a', 'b']));
        m.locked = true;
        for (const l of [...m.risk]) l();
        expect(m.pauseAll).toHaveBeenCalledExactlyOnceWith('riskLocked', { timeoutMs: mod.PAUSE_TIMEOUT_MS });
        expect(mod.lockPauseText(mod.getLockPause())).toBe('正在暫停伺服器條件單…');
        await flush();
        expect(mod.lockPauseText(mod.getLockPause())).toBe('伺服器條件單已暫停 3 筆；另有 2 筆已在送出，請到委託頁查看');
        expect(notice).toHaveBeenCalledExactlyOnceWith('info', expect.stringContaining('已暫停 3 筆'));
        await setLocked(false);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(mod.getLockPause()).toEqual({ phase: 'idle' });
        expect(m.pauseAll).toHaveBeenCalledTimes(1);
        await setLocked(true);
        expect(m.pauseAll).toHaveBeenCalledTimes(2);
    });

    it('失敗：顯示尚未暫停、只通知一次，持續重試到成功', async () => {
        seen();
        await load();
        m.pauseAll.mockResolvedValue({ ok: false, failure: down });
        mod.startLockPause({ notice });
        await setLocked(true);
        expect(mod.lockPauseText(mod.getLockPause())).toBe('伺服器條件單尚未暫停，請檢查連線');
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const tries = m.pauseAll.mock.calls.length;
        expect(tries).toBeGreaterThan(10);
        expect(mod.getLockPause()).toMatchObject({ phase: 'failed', attempts: tries });
        expect(notice).toHaveBeenCalledTimes(1);
        m.pauseAll.mockResolvedValue(paused(0));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(mod.lockPauseText(mod.getLockPause())).toBe('伺服器條件單已全部暫停');
        await vi.advanceTimersByTimeAsync(600_000);
        expect(m.pauseAll).toHaveBeenCalledTimes(tries + 1);
    });

    it('引擎拒絕：顯示原因，仍重試', async () => {
        seen();
        await load();
        m.pauseAll.mockResolvedValue({ ok: false, failure: { kind: 'rejected', code: 'SAFE_MODE', status: 503, message: '引擎狀態異常，只能查看' } });
        mod.startLockPause({ notice });
        await setLocked(true);
        expect(mod.lockPauseText(mod.getLockPause())).toBe('伺服器條件單尚未暫停：引擎狀態異常，只能查看');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(m.pauseAll).toHaveBeenCalledTimes(2);
    });

    it('失敗中解鎖：停止重試；網路恢復或回前景時立即重試', async () => {
        seen();
        await load();
        m.pauseAll.mockResolvedValue({ ok: false, failure: down });
        mod.startLockPause({ notice });
        await setLocked(true);
        m.onOnline!();
        await flush();
        expect(m.pauseAll).toHaveBeenCalledTimes(2);
        m.onVisibility!();
        await flush();
        expect(m.pauseAll).toHaveBeenCalledTimes(3);
        await setLocked(false);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(m.pauseAll).toHaveBeenCalledTimes(3);
    });

    it('請求途中解鎖又鎖單：舊的回應不採用，新的一輪會再送', async () => {
        seen();
        await load();
        let answer!: (v: unknown) => void;
        m.pauseAll.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        mod.startLockPause({ notice });
        await setLocked(true);
        await setLocked(false);
        await setLocked(true);
        expect(m.pauseAll).toHaveBeenCalledTimes(1);
        answer(paused(9));
        await flush();
        expect(m.pauseAll).toHaveBeenCalledTimes(2);
        expect(mod.getLockPause()).toMatchObject({ phase: 'paused', paused: 3 });
    });

    it('重新整理：上次沒成功會補做；已成功就不再暫停一次（可能已在別處恢復）', async () => {
        seen();
        await load();
        m.pauseAll.mockResolvedValue({ ok: false, failure: down });
        mod.startLockPause();
        await setLocked(true);
        const before = m.pauseAll.mock.calls.length;
        await load();
        m.pauseAll.mockResolvedValue(paused(2));
        mod.startLockPause();
        await flush();
        expect(m.pauseAll).toHaveBeenCalledTimes(before + 1);
        await load();
        mod.startLockPause();
        await flush();
        expect(m.pauseAll).toHaveBeenCalledTimes(before + 1);
        expect(mod.getLockPause()).toMatchObject({ phase: 'paused', paused: 2 });
    });

    it('彈出視窗：主視窗已完成就不送；主視窗不在時自己送', async () => {
        seen();
        await load();
        mod.startLockPause({ delayMs: 1500, notice });
        await setLocked(true);
        m.store.set('sj-cond-lock-paused', JSON.stringify({ paused: 4, alreadyDispatched: 0, at: Date.now() }));
        await vi.advanceTimersByTimeAsync(1500);
        expect(m.pauseAll).not.toHaveBeenCalled();
        expect(mod.getLockPause()).toMatchObject({ phase: 'paused', paused: 4 });
        await setLocked(false);
        await setLocked(true);
        await vi.advanceTimersByTimeAsync(1500);
        expect(m.pauseAll).toHaveBeenCalledTimes(1);
    });
});

describe('鎖單中，引擎的全部暫停已被解除', () => {
    const text = () => mod.lockPauseText(mod.getLockPause());
    const begin = async () => {
        seen();
        await load();
        m.lease.mockImplementation(async () => lease(true));
        mod.startLockPause({ notice });
        mod.startLease({ role: 'mobile', label: 'x', exits: () => null });
        await setLocked(true);
        await vi.advanceTimersByTimeAsync(mod.LEASE_RENEW_MS);
        expect(text()).toBe('伺服器條件單已暫停 3 筆');
        notice.mockClear();
    };
    it('續租回應沒有暫停：不再說已暫停，通知一次，不自動再暫停；再次暫停後改回', async () => {
        await begin();
        m.lease.mockImplementation(async () => lease(false));
        await vi.advanceTimersByTimeAsync(mod.LEASE_RENEW_MS * 3);
        expect(mod.getLockPause()).toMatchObject({ phase: 'resumed' });
        expect(text()).toContain('目前沒有暫停');
        expect(text()).not.toContain('已暫停');
        expect(notice).toHaveBeenCalledExactlyOnceWith('err', expect.stringContaining('目前沒有暫停'));
        expect(m.pauseAll).toHaveBeenCalledTimes(1);
        m.lease.mockImplementation(async () => lease(true));
        await vi.advanceTimersByTimeAsync(mod.LEASE_RENEW_MS);
        expect(text()).toBe('伺服器條件單已全部暫停');
    });
    it('條件單頁讀到的狀態也算；暫停之前就送出的讀取不算', async () => {
        await begin();
        link.notePausedAll(false, (mod.getLockPause() as { at: number }).at - 1);
        expect(mod.getLockPause().phase).toBe('paused');
        vi.advanceTimersByTime(10);
        link.notePausedAll(false, Date.now());
        expect(mod.getLockPause().phase).toBe('resumed');
        await setLocked(false);
        expect(text()).toBeNull();
    });
    it('重新整理：讀到引擎狀態之前只說正在確認', async () => {
        await begin();
        await load();
        let answer!: (v: unknown) => void;
        m.lease.mockImplementation(() => new Promise(r => { answer = r; }));
        mod.startLockPause({ notice });
        mod.startLease({ role: 'mobile', label: 'x', exits: () => null });
        expect(text()).toBe('鎖單時已送出暫停，正在確認伺服器條件單目前的狀態…');
        answer(lease(false));
        await flush();
        expect(text()).toContain('目前沒有暫停');
    });
});

describe('續租', () => {
    const exit: BrowserExit = { id: 'a', source: 'trigger', env: 'simulation', accountKey: 'k', code: '2330', side: 'Sell', lot: 'Common', cond: 'Cash' };

    it('啟動即送、每 30 秒續租；摘要或鎖單改變立即送；清單寫入 engine-link', async () => {
        let exits: BrowserExit[] = [];
        mod.startLease({ role: 'desktop', label: '桌面網頁', exits: () => exits });
        await flush();
        expect(m.lease).toHaveBeenCalledTimes(1);
        expect(link.getEngineList()).toMatchObject({ engineExits: [], pausedAll: false, safeMode: false });
        mod.leaseChanged();
        expect(m.lease).toHaveBeenCalledTimes(1);
        exits = [exit];
        mod.leaseChanged();
        await flush();
        expect(m.lease.mock.calls[1]![0]).toMatchObject({ label: '桌面網頁', locked: false, exits: [exit] });
        await setLocked(true);
        expect(m.lease.mock.calls[2]![0]).toMatchObject({ locked: true });
        await vi.advanceTimersByTimeAsync(mod.LEASE_RENEW_MS);
        expect(m.lease).toHaveBeenCalledTimes(4);
    });

    it('當日虧損達上限與解除：立即送出，不觸發全部暫停', async () => {
        mod.startLockPause({ notice });
        mod.startLease({ role: 'desktop', label: 'x', exits: () => [] });
        await flush();
        expect(m.lease.mock.calls[0]![0]).toMatchObject({ entryBlocked: false });
        for (const [i, on] of [true, false].entries()) {
            m.lossLimit = on;
            for (const l of [...m.risk]) l();
            await flush();
            expect(m.lease).toHaveBeenCalledTimes(i + 2);
            expect(m.lease.mock.calls[i + 1]![0]).toMatchObject({ entryBlocked: on, locked: false });
        }
        // 損益變動但沒有跨過上限：不送
        for (const l of [...m.risk]) l();
        expect(m.lease).toHaveBeenCalledTimes(3);
        expect(m.pauseAll).not.toHaveBeenCalled();
    });

    it('達上限後重新整理：讀到當日損益之前維持達上限；隔天不沿用；手機不沿用', async () => {
        const reload = async (role: 'desktop' | 'mobile') => {
            await load();
            m.lossLimit = false;
            m.pnlKnown = false;
            m.lease.mockClear();
            mod.startLease({ role, label: 'x', exits: () => null });
            await flush();
            return m.lease.mock.calls.at(-1)![0].entryBlocked as boolean;
        };
        expect(await reload('desktop')).toBe(false);
        m.lossLimit = true;
        for (const l of [...m.risk]) l();
        await flush();
        expect(await reload('mobile')).toBe(false);
        expect(await reload('desktop')).toBe(true);
        m.pnlKnown = true; // 讀到了，沒有達上限
        for (const l of [...m.risk]) l();
        await flush();
        expect(m.lease.mock.calls.at(-1)![0].entryBlocked).toBe(false);
        m.store.set('sj-cond-loss-limit-day', '2026-12-22');
        expect(await reload('desktop')).toBe(false);
    });

    it('risk.ts 在當日損益變動時就會通知（不必定期檢查）', async () => {
        const risk = await vi.importActual<typeof import('../../lib/risk')>('../../lib/risk');
        const states: boolean[] = [];
        risk.setRiskSettings({ enabled: true, maxDailyLoss: 1000 });
        const off = risk.subscribeRiskSettings(() => states.push(risk.dailyLossLimitReached()));
        risk.reportDailyPnl(-999);
        risk.reportDailyPnl(-1000);
        risk.reportDailyPnl(-500);
        off();
        expect(states).toEqual([false, true, false]);
    });

    it('送出途中又變動：完成後立刻補送', async () => {
        let exits: BrowserExit[] = [];
        let answer!: (v: unknown) => void;
        m.lease.mockImplementationOnce(() => new Promise(r => { answer = r; }));
        mod.startLease({ role: 'desktop', label: 'x', exits: () => exits });
        exits = [exit];
        mod.leaseChanged();
        expect(m.lease).toHaveBeenCalledTimes(1);
        answer(leased);
        await flush();
        expect(m.lease.mock.calls[1]![0].exits).toEqual([exit]);
    });

    it('clientId：重新整理後相同；桌面與手機不同', async () => {
        const id = mod.leaseClientId('desktop');
        expect(id).toMatch(/^desktop-[0-9a-f]{32}$/);
        await load();
        expect(mod.leaseClientId('desktop')).toBe(id);
        expect(mod.leaseClientId('mobile')).toBe(id.replace('desktop', 'mobile'));
    });

    it('手機：exits 為 null；隱藏時停止，回前景立即續租', async () => {
        mod.startLease({ role: 'mobile', label: '手機網頁', exits: () => null });
        await flush();
        expect(m.lease.mock.calls[0]![0].exits).toBeNull();
        m.visibility = 'hidden';
        m.onVisibility!();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(m.lease).toHaveBeenCalledTimes(1);
        m.visibility = 'visible';
        m.onVisibility!();
        await flush();
        expect(m.lease).toHaveBeenCalledTimes(2);
    });

    it('連上過之後失敗：很快重試，guard 要求時立即重讀', async () => {
        mod.startLease({ role: 'desktop', label: 'x', exits: () => [] });
        await flush();
        link.noteEngineContact();
        m.lease.mockResolvedValue({ ok: false, failure: down });
        await vi.advanceTimersByTimeAsync(mod.LEASE_RENEW_MS + 2_000);
        expect(m.lease).toHaveBeenCalledTimes(3);
        expect(link.getEngineList()!.failed).toBe(true);
        link.requestEngineRefresh();
        expect(m.lease).toHaveBeenCalledTimes(4);
        m.lease.mockResolvedValue(lease(false, true));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(link.getEngineList()).toMatchObject({ safeMode: true });
        expect(link.getEngineList()!.failed).toBeUndefined();
    });
});

describe('沒有部署引擎', () => {
    it.each([absent, { kind: 'unreachable', cause: 'gateway', status: 502 }, { kind: 'unreachable', cause: 'gateway', status: 503 }] as CondFailure[])('鎖單與續租都不顯示、不通知，請求很少（%j）', async failure => {
        m.pauseAll.mockResolvedValue({ ok: false, failure });
        m.lease.mockResolvedValue({ ok: false, failure });
        mod.startLockPause({ notice });
        mod.startLease({ role: 'mobile', label: 'x', exits: () => null });
        await setLocked(true);
        const texts = new Set<string | null>();
        mod.subscribeLockPause(() => texts.add(mod.lockPauseText(mod.getLockPause())));
        texts.add(mod.lockPauseText(mod.getLockPause()));
        for (let i = 0; i < 60; i++) {
            m.visibility = 'hidden';
            m.onVisibility!();
            await vi.advanceTimersByTimeAsync(30_000);
            m.visibility = 'visible';
            m.onVisibility!();
            m.onOnline!();
            await vi.advanceTimersByTimeAsync(30_000);
        }
        expect([...texts]).toEqual([null]);
        expect(notice).not.toHaveBeenCalled();
        expect(m.lease.mock.calls.length).toBeLessThan(10);
        expect(m.pauseAll.mock.calls.length).toBeLessThan(16);
        expect(link.getEngineList()).toBeNull();
    });
});
