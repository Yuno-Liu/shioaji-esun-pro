// 交易頁標頭的小鍵：股票有股期或權證才有入口、延後查、換商品不多查；股期／權證／指數期貨回到標的；面板延遲載入
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';
import { FUTURES_2330, WARRANTS_2330 } from '../../lib/__fixtures__/stock-derivs';

const m = vi.hoisted(() => ({ peek: vi.fn(), load: vi.fn(), contract: undefined as unknown, ensure: vi.fn(), navigate: vi.fn(), drop: vi.fn(), visible: true, sheet: vi.fn() }));
vi.mock('../../lib/stock-derivs', () => ({ peekHasDerivs: m.peek, loadHasDerivs: m.load }));
vi.mock('../../../lib/contracts-cache', () => ({ useContract: () => m.contract, ensureContract: m.ensure }));
vi.mock('../../lib/hash-router', () => ({ navigate: m.navigate }));
vi.mock('../../lib/symbol-list', () => ({ dropSourceSymbolList: m.drop }));
vi.mock('../trade-info/use-document-visible', () => ({ useDocumentVisible: () => m.visible }));
vi.mock('./load-deriv-sheet', () => ({ loadDerivSheet: m.sheet }));

import { closeDerivSheet, getDerivSheet } from '../../lib/deriv-link';
import { CHECK_DELAY_MS, DerivEntry, DerivSheetHost, underlyingOf } from './deriv-entry';

const stock = { code: '2330', security_type: 'STK', exchange: 'TSE', name: '台積電', region: 'TW' } as ContractInfo;
const fut = FUTURES_2330[0]!;
const index = { code: 'TXFA7', security_type: 'FUT', exchange: 'TAIFEX', underlying_kind: 'I', underlying_code: 'IX0001', region: 'TW' } as unknown as ContractInfo;
let view: ReactTestRenderer | undefined;
const all = (id: string): ReactTestInstance[] => view!.root.findAll(n => n.type === 'button' && n.props['data-testid'] === id);
const text = (n: unknown): string => (typeof n === 'string' ? n : ((n as { children?: unknown[] }).children ?? []).map(text).join(''));
const show = (contract: ContractInfo, sheet = false) => act(async () => {
    const el = createElement('div', null, createElement(DerivEntry, { contract }), sheet ? createElement(DerivSheetHost, { key: contract.code, contract }) : null);
    if (view) view.update(el);
    else view = create(el);
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.peek.mockReset();
    m.load.mockReset().mockResolvedValue(true);
    m.ensure.mockReset().mockResolvedValue(undefined);
    m.navigate.mockReset();
    m.drop.mockReset();
    m.sheet.mockReset().mockResolvedValue({ DerivSheet: ({ open, contract }: { open: boolean; contract: ContractInfo }) => (open ? createElement('div', { 'data-testid': 'sheet' }, contract.code) : null) });
    m.contract = undefined;
    m.visible = true;
    closeDerivSheet();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('股票', () => {
    it('頁面開了一會才查，確定有才顯示；按了才載入面板', async () => {
        await show(stock, true);
        expect(all('trade-derivs')).toHaveLength(0);
        await wait(CHECK_DELAY_MS - 1);
        expect(m.load).not.toHaveBeenCalled();
        await wait(1);
        expect(m.load.mock.calls).toEqual([['2330']]);
        expect(m.sheet).not.toHaveBeenCalled();
        await act(async () => { all('trade-derivs')[0]!.props.onClick(); });
        expect(getDerivSheet()).toBe('2330');
        await wait(0);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'sheet' && n.type === 'div')).toHaveLength(1);
    });

    it('兩種都沒有：不顯示；已經知道答案就不查', async () => {
        m.load.mockResolvedValue(false);
        await show(stock);
        await wait(CHECK_DELAY_MS);
        expect(all('trade-derivs')).toHaveLength(0);
        m.load.mockClear();
        m.peek.mockReturnValue(false);
        await show({ ...stock, code: '9999' });
        await wait(CHECK_DELAY_MS);
        m.peek.mockReturnValue(true);
        await show({ ...stock, code: '2317' });
        expect(all('trade-derivs')).toHaveLength(1);
        expect(m.load).not.toHaveBeenCalled();
    });

    it('連按換商品：只查停下來的那一檔；背景時不查', async () => {
        await show(stock);
        await wait(300);
        await show({ ...stock, code: '2317' });
        await wait(CHECK_DELAY_MS);
        expect(m.load.mock.calls).toEqual([['2317']]);
        m.visible = false;
        await show({ ...stock, code: '2454' });
        await wait(CHECK_DELAY_MS * 2);
        expect(m.load).toHaveBeenCalledTimes(1);
    });

    it('興櫃、美股、權證本身、組合單沒有股票的入口', async () => {
        for (const c of [{ ...stock, exchange: 'OES' }, { ...stock, region: 'US' }, { ...stock, code: '030157' }, { ...stock, combo: {} }]) {
            await show(c as unknown as ContractInfo);
            await wait(CHECK_DELAY_MS);
            expect(all('trade-derivs')).toHaveLength(0);
        }
        expect(m.load).not.toHaveBeenCalled();
    });
});

describe('回到標的', () => {
    it('股期、權證是股票；指數期貨是指數；其他沒有', () => {
        expect(underlyingOf(fut)).toEqual({ code: '2330', type: 'STK' });
        expect(underlyingOf(WARRANTS_2330[0]!)).toEqual({ code: '2330', type: 'STK' });
        expect(underlyingOf(index)).toEqual({ code: 'IX0001', type: 'IND' });
        expect(underlyingOf(stock)).toBeNull();
        expect(underlyingOf({ ...index, underlying_code: 'SPX' } as ContractInfo)).toBeNull();
        expect(underlyingOf({ ...index, underlying_kind: 'C', underlying_code: '1234' } as unknown as ContractInfo)).toBeNull();
        // 只憑代碼查到的權證：不知道標的
        expect(underlyingOf({ security_type: 'WRT', code: '030157', name: '030157' } as ContractInfo)).toBeNull();
    });

    it('名稱查一次；按了丟掉停在標的上的舊清單、開標的的交易頁', async () => {
        await show(fut);
        expect(text(all('trade-underlying')[0])).toBe('標的 2330 ›');
        expect(m.ensure.mock.calls).toEqual([['2330', 'STK']]);
        m.contract = stock;
        await show({ ...fut });
        expect(text(all('trade-underlying')[0])).toBe('標的 2330 台積電 ›');
        expect(m.ensure).toHaveBeenCalledTimes(1);
        await act(async () => { all('trade-underlying')[0]!.props.onClick(); });
        expect(m.drop).toHaveBeenCalledWith('2330');
        expect(m.navigate).toHaveBeenCalledWith({ name: 'trade', code: '2330' });
    });

    it('加權、櫃買直接顯示名稱；其他指數查到才顯示', async () => {
        await show(index);
        expect(text(all('trade-underlying')[0])).toBe('標的 加權 ›');
        expect(m.ensure).not.toHaveBeenCalled();
        await show({ ...index, underlying_code: 'IX0027' } as ContractInfo);
        expect(all('trade-underlying')).toHaveLength(0);
        expect(m.ensure.mock.calls).toEqual([['IX0027', 'IND']]);
    });
});
