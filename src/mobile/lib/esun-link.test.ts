// 玉山連線監看：什麼時候說「已停止／未登入」、什麼時候不說；連續兩次才提醒；沒用過玉山不發請求；收起與記住選定的環境。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    health: null as Record<string, unknown> | null,
    known: null as Record<string, unknown> | null,
    probeStatus: 502 as number | null,
    prodAvailable: true,
    switching: false,
    reconnecting: false,
    envSwitch: null as unknown,
    service: new Set<() => void>(),
    signals: new Set<(s: unknown) => void>(),
    refreshHealth: vi.fn(),
    ensureStream: vi.fn(),
    probe: vi.fn(),
}));
vi.mock('../../lib/esun', () => ({
    bridgeBase: () => '',
    HttpEsunDriver: class { health = m.probe; },
    esunTradeService: {
        getBridgeHealth: () => m.known,
        getSnapshot: () => ({ switching: m.switching }),
        isReconnecting: () => m.reconnecting,
        isEnvironmentAvailable: () => m.prodAvailable,
        refreshHealth: m.refreshHealth,
        subscribe: (l: () => void) => { m.service.add(l); return () => { m.service.delete(l); }; },
    },
}));
vi.mock('../../lib/esun/stream', () => ({
    ensureEsunOrderStream: m.ensureStream,
    onEsunStreamSignal: (l: (s: unknown) => void) => { m.signals.add(l); return () => { m.signals.delete(l); }; },
}));
vi.mock('./esun-reconnect', () => ({ getEsunReconnectState: () => ({ running: false, lastAttemptAt: 0 }) }));
vi.mock('./trading-activity', () => ({ getEnvSwitch: () => m.envSwitch }));

import type { EsunBridgeHealth } from '../../lib/esun';
import {
    checkEsunLink,
    classifyEsunHealth,
    CONFIRM_MS,
    dismissEsunLink,
    getEsunLink,
    HEALTHY_INTERVAL_MS,
    rememberEsunEnv,
    resetEsunLinkForTest,
    RESUME_DELAY_MS,
    startEsunLink,
    TICK_MS,
} from './esun-link';

const PROD = { ok: true, environment: 'PRODUCTION', loggedIn: true, sessionExpired: false, loginError: null };
const SIM_OUT = { ok: true, environment: 'SIMULATION', loggedIn: false, sessionExpired: false, loginError: '找不到憑證檔案：cert.p12' };
const SIM = { ...SIM_OUT, loggedIn: true, loginError: null };
const verdict = (h: Record<string, unknown>, wanted: string | null = null) => classifyEsunHealth(h as unknown as EsunBridgeHealth, wanted);

const store = new Map<string, string>();
let healthz: () => Promise<{ ok: boolean }>;
const fetchMock = vi.fn((_url: string) => healthz());
let stop: (() => void) | null = null;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 25, 10, 0, 0)));
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
    vi.stubGlobal('fetch', fetchMock);
    healthz = async () => ({ ok: true });
    Object.assign(m, { health: PROD, known: PROD, probeStatus: 502, prodAvailable: true, switching: false, reconnecting: false, envSwitch: null });
    m.refreshHealth.mockReset().mockImplementation(async () => { if (m.health) m.known = m.health; return m.health; });
    m.probe.mockReset().mockImplementation(async () => { if (m.probeStatus !== null) throw Object.assign(new Error('x'), { status: m.probeStatus }); return PROD; });
    m.ensureStream.mockReset();
    fetchMock.mockClear();
    resetEsunLinkForTest();
});
afterEach(() => {
    stop?.();
    stop = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('classifyEsunHealth', () => {
    it('names each problem', () => {
        expect(verdict(PROD)).toEqual({ issue: null, detail: null });
        expect(verdict(SIM_OUT)).toEqual({ issue: 'not-production', detail: '找不到憑證檔案：cert.p12' });
        expect(verdict({ ...PROD, loggedIn: false, loginError: '登入失敗' })).toEqual({ issue: 'relogin', detail: '登入失敗' });
        expect(verdict({ ...PROD, loggedIn: false, sessionExpired: true, manualReconnectRequired: true })?.issue).toBe('relogin');
        expect(verdict({ ...PROD, loggedIn: false, loginLocked: true, loginLockReason: '密碼錯誤' })).toEqual({ issue: 'locked', detail: '密碼錯誤' });
        // 正式環境仍登入（例如切換模擬失敗後鎖定）：照常可以下單，不提醒
        expect(verdict({ ...PROD, loginLocked: true, loginLockReason: '密碼錯誤' })?.issue).toBeNull();
    });

    it('a logged-in simulation is only a reminder when this device last used production', () => {
        expect(verdict(SIM)?.issue).toBeNull();
        expect(verdict(SIM, 'SIMULATION')?.issue).toBeNull();
        expect(verdict(SIM, 'PRODUCTION')?.issue).toBe('simulation');
    });

    it('without a production profile there is nothing to restore', () => {
        m.prodAvailable = false;
        expect(verdict(SIM_OUT)?.issue).toBeNull();
    });

    it('keeps the previous conclusion while something is in progress', () => {
        expect(verdict({ ...PROD, loggedIn: false, sessionExpired: true, manualReconnectRequired: false })).toBeUndefined();
        expect(verdict({ ...SIM_OUT, envSwitchInProgress: true })).toBeUndefined();
        m.switching = true;
        expect(verdict(SIM_OUT)).toBeUndefined();
        m.switching = false;
        m.reconnecting = true;
        expect(verdict(SIM_OUT)).toBeUndefined();
        m.reconnecting = false;
        m.envSwitch = { target: 'PRODUCTION' };
        expect(verdict(SIM_OUT)).toBeUndefined();
    });
});

describe('unreachable bridge', () => {
    beforeEach(() => { m.health = null; });

    it.each([502, 503, 504])('HTTP %i with a healthy web server means stopped', async status => {
        m.probeStatus = status;
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBe('stopped');
        expect(fetchMock.mock.calls[0]![0]).toBe('/healthz');
    });

    it.each([0, 403, 500])('HTTP %i is not proof that it stopped', async status => {
        m.probeStatus = status;
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: null, note: 'no-answer', checking: false });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a device that never used E.SUN is not told that it stopped, even from the account page', async () => {
        m.known = null;
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBeNull();
        expect(m.probe).not.toHaveBeenCalled();
    });

    it('is not blamed when the web server itself does not answer', async () => {
        healthz = async () => ({ ok: false });
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBeNull();
        healthz = async () => { throw new Error('offline'); };
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBeNull();
    });

    it('going offline keeps the previous conclusion', async () => {
        await checkEsunLink(true);
        m.probeStatus = 0;
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: 'stopped', note: 'no-answer' });
    });

    it('stopped → started without login → logged in, and the report stream is opened', async () => {
        await checkEsunLink(true);
        m.health = SIM_OUT;
        await checkEsunLink();
        expect(getEsunLink().issue).toBe('stopped'); // 換成另一個問題也要看兩次
        await vi.advanceTimersByTimeAsync(CONFIRM_MS);
        await checkEsunLink();
        expect(getEsunLink().issue).toBe('not-production');
        expect(m.ensureStream).toHaveBeenCalledTimes(1);
        m.health = PROD;
        await checkEsunLink();
        expect(getEsunLink().issue).toBeNull();
        expect(m.ensureStream).toHaveBeenCalledTimes(1);
    });
});

describe('re-check button', () => {
    it('started but maybe still logging in: says so, then concludes on the second look', async () => {
        stop = startEsunLink();
        m.health = null;
        await checkEsunLink(true);
        m.health = { ...SIM_OUT, loginError: null };
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: 'stopped', note: 'starting', checking: false });
        await vi.advanceTimersByTimeAsync(CONFIRM_MS + 100);
        expect(getEsunLink()).toMatchObject({ issue: 'not-production', note: null });
    });

    it('pressed during a background read: reacts at once and reads once more, however often it is pressed', async () => {
        const release: (() => void)[] = [];
        m.refreshHealth.mockImplementation(() => new Promise(r => { release.push(() => r(PROD)); }));
        void checkEsunLink();
        const pressed = checkEsunLink(true);
        void checkEsunLink(true);
        void checkEsunLink(true);
        expect(getEsunLink().checking).toBe(true);
        release[0]!();
        await vi.advanceTimersByTimeAsync(0);
        expect(getEsunLink().checking).toBe(true);
        release[1]!();
        await pressed;
        expect(m.refreshHealth).toHaveBeenCalledTimes(2);
        expect(getEsunLink().checking).toBe(false);
    });
});

describe('watching', () => {
    it('sends nothing on a device that never used E.SUN', async () => {
        m.known = null;
        stop = startEsunLink();
        m.service.forEach(l => l());
        await vi.advanceTimersByTimeAsync(5 * HEALTHY_INTERVAL_MS);
        expect(m.refreshHealth).not.toHaveBeenCalled();
    });

    it('a cold start with a stopped bridge reminds after the second look', async () => {
        m.known = null;
        m.health = null;
        store.set('esun_trading_environment', 'PRODUCTION');
        stop = startEsunLink();
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 100);
        expect(m.refreshHealth).toHaveBeenCalledTimes(1);
        expect(getEsunLink().issue).toBeNull();
        await vi.advanceTimersByTimeAsync(CONFIRM_MS + 100);
        expect(getEsunLink().issue).toBe('stopped');
    });

    it('a restart that recovers between the two looks is never shown', async () => {
        stop = startEsunLink();
        m.health = null;
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 100);
        m.health = PROD;
        await vi.advanceTimersByTimeAsync(CONFIRM_MS + 100);
        expect(getEsunLink().issue).toBeNull();
        // 之後再停一次，仍要重新連續看到兩次
        m.health = null;
        await checkEsunLink();
        expect(getEsunLink().issue).toBeNull();
    });

    it('healthy: about once a minute; with a problem: every tick; recovery clears it', async () => {
        stop = startEsunLink();
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 100);
        m.refreshHealth.mockClear();
        await vi.advanceTimersByTimeAsync(4 * HEALTHY_INTERVAL_MS);
        expect(m.refreshHealth.mock.calls.length).toBeLessThanOrEqual(4);
        expect(m.refreshHealth.mock.calls.length).toBeGreaterThanOrEqual(2);
        m.health = null;
        await checkEsunLink(true);
        m.refreshHealth.mockClear();
        await vi.advanceTimersByTimeAsync(2 * TICK_MS);
        expect(m.refreshHealth).toHaveBeenCalledTimes(2);
        m.health = PROD;
        await vi.advanceTimersByTimeAsync(TICK_MS);
        expect(getEsunLink().issue).toBeNull();
    });

    it('its own reads do not trigger another read; a change elsewhere and the report stream do', async () => {
        m.refreshHealth.mockImplementation(async () => { m.service.forEach(l => l()); return PROD; });
        stop = startEsunLink();
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 1_000);
        expect(m.refreshHealth).toHaveBeenCalledTimes(1);
        m.service.forEach(l => l());
        await vi.advanceTimersByTimeAsync(1_000);
        expect(m.refreshHealth).toHaveBeenCalledTimes(2);
        m.signals.forEach(l => l({ kind: 'down', message: '' }));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(m.refreshHealth).toHaveBeenCalledTimes(3);
    });

    it('stops in the background and looks again on return', async () => {
        const doc = { visibilityState: 'visible', addEventListener: vi.fn(), removeEventListener: vi.fn() };
        vi.stubGlobal('document', doc);
        stop = startEsunLink();
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 100);
        m.refreshHealth.mockClear();
        doc.visibilityState = 'hidden';
        await vi.advanceTimersByTimeAsync(5 * HEALTHY_INTERVAL_MS);
        expect(m.refreshHealth).not.toHaveBeenCalled();
        doc.visibilityState = 'visible';
        (doc.addEventListener.mock.calls[0]![1] as () => void)();
        await vi.advanceTimersByTimeAsync(RESUME_DELAY_MS + 100);
        expect(m.refreshHealth).toHaveBeenCalledTimes(1);
    });

    it('stopping removes every listener and timer', async () => {
        startEsunLink()();
        expect(m.service.size + m.signals.size).toBe(0);
        await vi.advanceTimersByTimeAsync(5 * HEALTHY_INTERVAL_MS);
        expect(m.refreshHealth).not.toHaveBeenCalled();
    });
});

describe('dismissing', () => {
    it('hides the same problem only; another problem shows again', async () => {
        m.health = null;
        await checkEsunLink(true);
        dismissEsunLink();
        await checkEsunLink();
        expect(getEsunLink()).toMatchObject({ issue: 'stopped', dismissed: true });
        m.health = SIM_OUT;
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: 'not-production', dismissed: false });
    });

    it('a dismissed outage stays dismissed after a reload, until the bridge answers again', async () => {
        m.health = null;
        await checkEsunLink(true);
        dismissEsunLink();
        resetEsunLinkForTest(); // 重新載入
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: 'stopped', dismissed: true });
        m.health = PROD;
        await checkEsunLink();
        m.health = null;
        await checkEsunLink(true);
        expect(getEsunLink()).toMatchObject({ issue: 'stopped', dismissed: false });
    });

    it('production is remembered once seen; keeping simulation stops the reminder until production is used again', async () => {
        await checkEsunLink();
        m.health = SIM;
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBe('simulation');
        dismissEsunLink();
        expect(getEsunLink().issue).toBeNull();
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBeNull();
        rememberEsunEnv('PRODUCTION');
        await checkEsunLink(true);
        expect(getEsunLink().issue).toBe('simulation');
    });
});
