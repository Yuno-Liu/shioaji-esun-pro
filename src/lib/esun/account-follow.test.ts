// src/lib/esun/account-follow.test.ts — 玉山環境改變時，選取的下單帳戶何時跟著換（EsunTradeService ＋ 真的 account-store）

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../types/portfolio';

const { fetchAccounts, notify } = vi.hoisted(() => ({ fetchAccounts: vi.fn(), notify: vi.fn() }));
vi.mock('../shioaji', () => ({ fetchAccounts }));
vi.mock('../trade', () => ({ notify }));

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
};

const sinopac: Account = { account_type: 'S', broker_id: '9A95', account_id: '0000001', person_id: 'P', signed: true, username: '永豐' };
const listed = { broker_id: '8840', account_id: '1234567', person_id: 'P', signed: true, username: '玉山' };

/** 假 bridge：environment 可由「別的裝置」直接改，或由 switchEnvironment 改 */
const bridge = { environment: 'SIMULATION' as 'SIMULATION' | 'PRODUCTION' };
const driver = {
    name: 'test-bridge',
    health: async () => ({
        ok: true, configured: true, problems: [], environment: bridge.environment, entry: '', loggedIn: true, loginError: null,
        availableEnvironments: ['SIMULATION', 'PRODUCTION'], account: listed, accounts: [listed],
    }),
    accounts: async () => [listed],
    switchEnvironment: async (target: 'SIMULATION' | 'PRODUCTION') => {
        bridge.environment = target;
        return { ok: true, environment: target, entry: '', account: listed };
    },
};

let accounts: typeof import('../account-store');
let service: import('./service').EsunTradeService;

beforeEach(async () => {
    vi.resetModules();
    store.clear();
    notify.mockReset();
    bridge.environment = 'SIMULATION';
    fetchAccounts.mockReset();
    fetchAccounts.mockResolvedValue([sinopac]);
    accounts = await import('../account-store');
    const info = await import('../server-info-store');
    info.observeServerInfo(info.beginServerInfoRequest(), { simulation: true } as import('../shioaji').ServerInfo);
    const { EsunTradeService } = await import('./service');
    const { UnavailableEsunDriver } = await import('./http-driver');
    service = new EsunTradeService(new UnavailableEsunDriver());
    await accounts.loadAccountsShared();
    service.setDriver(driver as never);
    await service.refreshHealth();
    accounts.selectAccount(accounts.getAccountState().accounts.find(a => a.broker_id === '8840-SIM')!);
    expect(accounts.accountFor('S')?.broker_id).toBe('8840-SIM');
});

describe('玉山環境改變時的選取', () => {
    it('在這個視窗切換環境：選取跟著換到新環境的同一帳號', async () => {
        const result = await service.switchEnvironment('PRODUCTION');
        expect(result.ok).toBe(true);
        expect(accounts.accountFor('S')).toMatchObject({ broker_id: '8840', account_id: '1234567' });
        expect(notify).not.toHaveBeenCalled();
    });

    it('別的裝置切到正式：停用下單並提示重選；切回模擬就恢復', async () => {
        bridge.environment = 'PRODUCTION';
        await service.refreshHealth();
        expect(accounts.getAccountState().accounts.map(a => a.broker_id)).toEqual(['9A95', '8840']);
        expect(accounts.accountFor('S')).toBeUndefined();
        await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
        bridge.environment = 'SIMULATION';
        await service.refreshHealth();
        expect(accounts.accountFor('S')?.broker_id).toBe('8840-SIM');
    });
});
