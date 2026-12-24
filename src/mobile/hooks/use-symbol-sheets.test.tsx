// 換商品、離開交易頁：屬於上一檔商品的面板與確認都關掉（只關，不送出）；不是交易頁之間的切換不動
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ resolve: vi.fn(), batch: false }));
vi.mock('../../lib/order-confirm', () => ({ resolveOrderConfirm: m.resolve }));
vi.mock('../lib/batch-exit-auth', () => ({ isBatchExitActive: () => m.batch }));

import { getCondWizardRequest, openCondWizard, resetCondLinkForTest } from '../components/cond/cond-link';
import type { MobileRoute } from '../lib/hash-router';
import { closeDerivSheet, getDerivSheet, openDerivSheet } from '../lib/deriv-link';
import { getMobileUi, openOrderAction, openTicket, resetMobileUiForTest } from '../lib/mobile-store';
import { closePriceAlerts, getAlertSheetView, openPriceAlerts } from '../lib/price-alert-link';
import { useCloseSheetsOnSymbolChange } from './use-symbol-sheets';

function Host({ route }: { route: MobileRoute }) {
    useCloseSheetsOnSymbolChange(route);
    return null;
}
let view: ReactTestRenderer | undefined;
const go = (route: MobileRoute) => act(async () => {
    if (view) view.update(createElement(Host, { route }));
    else view = create(createElement(Host, { route }));
});
const trade = (code: string): MobileRoute => ({ name: 'trade', code });
const openAll = () => {
    openTicket({ code: '2330' });
    openOrderAction('t1');
    openCondWizard({ problem: null });
    openPriceAlerts('2330');
    openDerivSheet('2330');
    m.resolve.mockClear();
};
const opened = () => [getMobileUi().ticket, getMobileUi().orderAction, getCondWizardRequest(), getAlertSheetView(), getDerivSheet()].filter(Boolean).length;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.resolve.mockReset();
    m.batch = false;
    resetMobileUiForTest();
    resetCondLinkForTest();
    closePriceAlerts();
    closeDerivSheet();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('屬於某一檔商品的面板', () => {
    it.each([
        ['換到別的商品', trade('2330'), trade('2317')],
        ['離開交易頁', trade('2330'), { name: 'watchlist' }],
        ['從別頁進入交易頁', { name: 'watchlist' }, trade('2317')],
    ] as [string, MobileRoute, MobileRoute][])('%s：全部關掉，待確認的委託只會取消', async (_name, from, to) => {
        await go(from);
        openAll();
        expect(opened()).toBe(5);
        await go(to);
        expect(opened()).toBe(0);
        expect(m.resolve).toHaveBeenCalled();
        expect(m.resolve.mock.calls.every(([approved]) => approved === false)).toBe(true);
    });

    it('同一檔重繪、不是交易頁之間的切換：不動', async () => {
        await go(trade('2330'));
        openAll();
        await go(trade('2330'));
        expect(opened()).toBe(5);
        await go({ name: 'orders' });
        openAll();
        await go({ name: 'positions' });
        expect(opened()).toBe(5);
        expect(m.resolve).not.toHaveBeenCalled();
    });

    it('持倉多選出清進行中：不碰它的確認', async () => {
        await go({ name: 'positions' });
        m.batch = true;
        await go(trade('2330'));
        expect(m.resolve).not.toHaveBeenCalled();
    });
});
