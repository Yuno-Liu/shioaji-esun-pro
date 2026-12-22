// src/lib/account-store-shared.test.ts — boot's store load and the
// trade-report subscription share one /auth/accounts request (#142)

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchAccounts } = vi.hoisted(() => ({ fetchAccounts: vi.fn() }));
vi.mock('./shioaji', () => ({ fetchAccounts }));

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
};

const account = { account_type: 'S', broker_id: 'b', account_id: 'a', person_id: 'p', signed: true, username: 'u' };

let mod: typeof import('./account-store');
let info: typeof import('./server-info-store');
beforeEach(async () => {
    vi.resetModules();
    store.clear();
    fetchAccounts.mockReset();
    mod = await import('./account-store');
    info = await import('./server-info-store');
});

describe('unsigned simulation accounts (#228)', () => {
    const unsigned = { ...account, signed: false };
    const mode = (simulation: boolean) => info.observeServerInfo(info.beginServerInfoRequest(), { simulation } as import('./shioaji').ServerInfo);

    it('restores the simulation choice after temporarily falling back to a signed account', async () => {
        mode(true);
        const signed = { ...account, account_id: 'signed' };
        fetchAccounts.mockResolvedValue([signed, unsigned]);
        await mod.loadAccountsShared();
        mod.selectAccount(unsigned);
        mode(false);
        expect(mod.accountFor('S')).toBe(signed);
        await mod.loadAccountsShared();
        mode(true);
        expect(mod.accountFor('S')).toBe(unsigned);
    });

    it('a choice made while the mode is unknown is kept when it is simulation again', async () => {
        mode(true);
        const futures = (account_id: string, signed = true) => ({ ...account, account_type: 'F', account_id, signed });
        const [a, b, u] = [futures('a'), futures('b'), futures('u', false)];
        fetchAccounts.mockResolvedValue([a, b, u, unsigned]);
        await mod.loadAccountsShared();
        mod.selectAccount(a);
        info.forgetServerInfo('');
        mod.selectAccount(b);
        mode(true);
        expect(mod.accountFor('F')).toBe(b);
        expect(mod.accountFor('S')).toBe(unsigned); // the other type is still restored
        // known production: the simulation choice stays its own
        mod.selectAccount(u);
        mode(false);
        mod.selectAccount(a);
        mode(true);
        expect(mod.accountFor('F')).toBe(u);
    });

    it('selects unsigned stock and futures accounts in simulation without changing signed', async () => {
        mode(true);
        const futures = { ...unsigned, account_type: 'F', account_id: 'f' };
        fetchAccounts.mockResolvedValue([unsigned, futures]);
        await mod.loadAccountsShared();
        expect(mod.accountFor('S')).toBe(unsigned);
        expect(mod.accountFor('F')).toBe(futures);
        mod.selectAccount(unsigned);
        expect(mod.getAccountState().selectedStock).toBe(unsigned);
        expect(unsigned.signed).toBe(false);
    });

    it.each([false, undefined])('blocks unsigned accounts when simulation=%s', async simulation => {
        if (simulation !== undefined) mode(simulation);
        fetchAccounts.mockResolvedValue([unsigned]);
        await mod.loadAccountsShared();
        mod.selectAccount(unsigned);
        expect(mod.getAccountState().selectedStock).toBeNull();
        expect(mod.accountFor('S')).toBeUndefined();
    });

    it('recalculates selection when unknown mode becomes simulation, then blocks production and unknown again', async () => {
        const second = { ...unsigned, account_id: 'second' };
        store.set('sj-pro-accounts-selected', JSON.stringify({ stock: 'b-second' }));
        fetchAccounts.mockResolvedValue([unsigned, second]);
        await mod.loadAccountsShared();
        expect(mod.accountFor('S')).toBeUndefined();
        const listener = vi.fn();
        const stop = mod.subscribeAccounts(listener);
        try {
            mode(true);
            expect(mod.accountFor('S')).toBe(second);
            expect(listener).toHaveBeenCalledOnce();
            expect(fetchAccounts).toHaveBeenCalledOnce();
            mode(false);
            expect(mod.getAccountState().selectedStock).toBeNull();
            mode(true);
            expect(mod.accountFor('S')).toBe(second);
            info.forgetServerInfo('');
            expect(mod.getAccountState().selectedStock).toBeNull();
            expect(second.signed).toBe(false);
        } finally { stop(); }
    });
});

describe('shared account read', () => {
    it('store load + subscription at the same time → one request', async () => {
        let release!: (v: unknown) => void;
        fetchAccounts.mockReturnValue(new Promise((r) => { release = r; }));
        mod.ensureAccounts();
        const sub = mod.loadAccountsShared();
        release([account]);
        expect(await sub).toEqual([account]);
        expect(fetchAccounts).toHaveBeenCalledTimes(1);
        expect(mod.getAccountState()).toMatchObject({ loaded: true, selectedStock: account });
    });

    it('the subscription sees failures (the store load swallows them)', async () => {
        fetchAccounts.mockRejectedValue(new Error('503'));
        await expect(mod.loadAccountsShared()).rejects.toThrow('503');
        await mod.refreshAccounts();
        expect(mod.getAccountState()).toMatchObject({ loaded: true, loadError: true, accounts: [] });
    });

    it('a re-read keeps this window\'s selection, not what another window saved', async () => {
        const a2 = { ...account, account_id: 'a2' };
        fetchAccounts.mockResolvedValue([account, a2]);
        await mod.loadAccountsShared();
        mod.selectAccount(account); // this window trades on 'a'
        // another window picks a2 and saves it
        store.set('sj-pro-accounts-selected', JSON.stringify({ stock: 'b-a2' }));
        await mod.loadAccountsShared(); // e.g. trade-report re-subscription
        expect(mod.getAccountState().selectedStock).toEqual(account);
        await mod.refreshAccounts();
        expect(mod.getAccountState().selectedStock).toEqual(account);
    });

    it('falls back when the selected account is gone or no longer signed', async () => {
        const a2 = { ...account, account_id: 'a2' };
        fetchAccounts.mockResolvedValue([account, a2]);
        await mod.loadAccountsShared();
        mod.selectAccount(a2);
        fetchAccounts.mockResolvedValue([account, { ...a2, signed: false }]);
        await mod.loadAccountsShared();
        expect(mod.getAccountState().selectedStock).toEqual(account);
    });

    it('a type with no signed account at first load still gets the saved pick later', async () => {
        const a2 = { ...account, account_id: 'a2' };
        store.set('sj-pro-accounts-selected', JSON.stringify({ stock: 'b-a2' }));
        fetchAccounts.mockResolvedValue([{ ...account, signed: false }, { ...a2, signed: false }]);
        await mod.loadAccountsShared();
        expect(mod.getAccountState().selectedStock).toBeNull();
        fetchAccounts.mockResolvedValue([account, a2]); // both signed now
        await mod.loadAccountsShared();
        expect(mod.getAccountState().selectedStock).toEqual(a2); // not the first
    });

    it('the first load still honours the saved selection', async () => {
        const a2 = { ...account, account_id: 'a2' };
        store.set('sj-pro-accounts-selected', JSON.stringify({ stock: 'b-a2' }));
        fetchAccounts.mockResolvedValue([account, a2]);
        await mod.loadAccountsShared();
        expect(mod.getAccountState().selectedStock).toEqual(a2);
    });

    it('a later read is a fresh request', async () => {
        fetchAccounts.mockResolvedValue([account]);
        await mod.loadAccountsShared();
        await mod.loadAccountsShared();
        expect(fetchAccounts).toHaveBeenCalledTimes(2);
    });
});

describe('unified active account & broker account replacement', () => {
    it('getActiveAccount falls back from selectedAccount to selectedStock, futures, or first', async () => {
        const f1 = { ...account, account_type: 'F', account_id: 'f1' };
        fetchAccounts.mockResolvedValue([account, f1]);
        await mod.loadAccountsShared();
        expect(mod.getActiveAccount()).toEqual(account);
        mod.selectAccount(f1);
        expect(mod.getAccountState().selectedAccount).toEqual(f1);
        expect(mod.getActiveAccount()).toEqual(f1);
    });

    it('replaceExternalAccountsForBroker re-keys the broker accounts and moves the selection without mutating the old snapshot', async () => {
        // 玉山帳戶鍵含環境：同一帳號切到正式環境就是另一個帳戶鍵
        const esunSim = { account_type: 'S', broker_id: '8840-SIM', account_id: '1234567', signed: true, username: '玉山證券', person_id: '' };
        const esunProd = { account_type: 'S', broker_id: '8840', account_id: '1234567', signed: true, username: '玉山證券', person_id: '' };
        fetchAccounts.mockResolvedValue([account, esunSim]);
        await mod.loadAccountsShared();
        mod.selectAccount(esunSim);
        expect(mod.getActiveAccount()).toEqual(esunSim);
        const before = mod.getAccountState();

        mod.replaceExternalAccountsForBroker((b) => b.startsWith('8840'), [esunProd]);
        const state = mod.getAccountState();
        expect(state.accounts).toEqual([account, esunProd]);
        expect(state.selectedAccount).toEqual(esunProd);
        expect(state.selectedStock).toEqual(esunProd);
        // useSyncExternalStore 的舊快照物件不可被改寫
        expect(state).not.toBe(before);
        expect(before.selectedAccount).toEqual(esunSim);
        expect(before.selectedStock).toEqual(esunSim);
    });

    it('replaceExternalAccountsForBroker falls back to the default pick when the broker has no accounts left', async () => {
        const esunSim = { account_type: 'S', broker_id: '8840-SIM', account_id: '1234567', signed: true, username: '玉山證券', person_id: '' };
        fetchAccounts.mockResolvedValue([account, esunSim]);
        await mod.loadAccountsShared();
        mod.selectAccount(esunSim);
        mod.replaceExternalAccountsForBroker((b) => b.startsWith('8840'), []);
        const state = mod.getAccountState();
        expect(state.accounts).toEqual([account]);
        expect(state.selectedStock).toEqual(account);
        expect(mod.getActiveAccount()).toEqual(account);
    });

    it('registerExternalAccounts keys accounts by type, broker and account id', async () => {
        const esunA = { account_type: 'S', broker_id: '8840', account_id: '1234567', signed: true, username: '玉山', person_id: '' };
        const esunB = { account_type: 'S', broker_id: '8840', account_id: '7654321', signed: true, username: '玉山', person_id: '' };
        fetchAccounts.mockResolvedValue([account]);
        await mod.loadAccountsShared();
        mod.registerExternalAccounts([esunA]);
        mod.selectAccount(esunA);
        const before = mod.getAccountState();

        // 同一券商的另一個帳號是另一個帳戶，不會無聲取代已選取的帳戶
        mod.registerExternalAccounts([esunB]);
        mod.registerExternalAccounts([{ ...esunA, username: '玉山證券' }]);
        const state = mod.getAccountState();
        expect(state.accounts.filter(a => a.broker_id === '8840').map(a => a.account_id)).toEqual(['1234567', '7654321']);
        expect(mod.getActiveAccount()).toMatchObject({ account_id: '1234567' });
        expect(before.accounts.filter(a => a.broker_id === '8840')).toHaveLength(1);
    });

    it('fork：美股（H）帳戶不會成為頂欄的作用中帳戶，即使和 S 共用帳戶鍵', async () => {
        const s = { ...account };
        const h = { ...account, account_type: 'H' };
        fetchAccounts.mockResolvedValue([h, s]);
        await mod.loadAccountsShared();
        expect(mod.getActiveAccount()).toBe(s);
        mod.selectAccount(h);
        expect(mod.getAccountState().selectedIntl).toBe(h);
        expect(mod.getAccountState().selectedAccount).toBe(s);
        expect(mod.getActiveAccount()).toBe(s);
        // 重新載入後，存檔的作用中帳戶鍵也不會對到 H
        await mod.loadAccountsShared();
        expect(mod.getActiveAccount()).toBe(s);
        // 沒有選取時的後備也跳過 H
        expect(mod.getActiveAccount({ accounts: [h, s] })).toBe(s);
        expect(mod.getActiveAccount({ accounts: [h] })).toBeNull();
    });
});

describe('H (複委託) accounts', () => {
    it('selects H separately from S even with the same broker/account id', async () => {
        const s = { ...account };
        const h = { ...account, account_type: 'H' };
        fetchAccounts.mockResolvedValue([s, h]);
        await mod.loadAccountsShared();
        expect(mod.accountFor('S')).toBe(s);
        expect(mod.accountFor('H')).toBe(h);
        expect(mod.getAccountState().selectedIntl).toBe(h);
        const h2 = { ...h, account_id: 'h2' };
        fetchAccounts.mockResolvedValue([s, h, h2]);
        await mod.loadAccountsShared();
        mod.selectAccount(h2);
        expect(mod.accountFor('H')).toBe(h2);
        expect(mod.accountFor('S')).toBe(s);
        expect(JSON.parse(store.get('sj-pro-accounts-selected')!).intl).toBe('b-h2');
    });
});
