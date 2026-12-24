// 「選擇權」入口：哪些商品有、點了去哪裡、從選擇權合約進去時記住它的到期日
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractBase, ContractInfo } from '../../../lib/types/contract';
import { janContracts } from './chain-test-data';

const nav = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('../../lib/hash-router', async importOriginal => ({ ...await importOriginal<object>(), navigate: nav.navigate }));

import { hasOptionChain, OptionsEntry, resetOptionExpiryForTest, savedOptionExpiry, saveOptionExpiry } from './options-entry';

const of = (security_type: string, code: string) => ({ security_type, code }) as ContractBase;
let view: ReactTestRenderer;
const render = async (contract: ContractBase | ContractInfo | undefined) => { await act(async () => { view = create(createElement(OptionsEntry, { contract })); }); };

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const box = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => { box.set(k, v); } });
    resetOptionExpiryForTest();
    nav.navigate.mockClear();
});
afterEach(async () => { await act(async () => view?.unmount()); vi.unstubAllGlobals(); });

describe('選擇權入口', () => {
    it('加權、台指期三種、台指選擇權（含週選）才有', () => {
        for (const c of [of('IND', 'IX0001'), of('FUT', 'TXFR1'), of('FUT', 'TXFA7'), of('FUT', 'MXFR2'), of('FUT', 'TMFA7'), of('OPT', 'TXO37400A7'), of('OPT', 'TX537400L6')]) expect(hasOptionChain(c), c.code).toBe(true);
        for (const c of [undefined, of('IND', 'IX0043'), of('STK', '2330'), of('FUT', 'EXFR1'), of('FUT', 'CDFA7'), of('OPT', 'TEO01000A7'), of('WRT', '030001')]) expect(hasOptionChain(c), c?.code).toBe(false);
    });
    it('點了開 #/options；從選擇權合約進去時改看它的到期日，從台指期進去保留之前選的', async () => {
        saveOptionExpiry('TX5:2026-12-30');
        await render(of('FUT', 'TXFR1'));
        const tap = () => act(async () => { view.root.findAllByProps({ 'data-testid': 'options-entry' }).at(-1)!.props.onClick(); });
        await tap();
        expect(nav.navigate).toHaveBeenLastCalledWith({ name: 'options' });
        expect(savedOptionExpiry()).toBe('TX5:2026-12-30');
        await act(async () => view.unmount());
        await render(janContracts()[0]);
        await tap();
        expect(savedOptionExpiry()).toBe('TXO:2027-01-20');
    });
    it('其他商品不顯示', async () => {
        await render(of('STK', '2330'));
        expect(view.toJSON()).toBeNull();
    });
});
