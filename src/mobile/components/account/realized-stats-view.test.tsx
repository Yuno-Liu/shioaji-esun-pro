// 已實現損益統計：期間、遮蔽金額（圖與無障礙文字都不露數字）、鍵盤選日期、每檔合計
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ privMoney: false }));
vi.mock('../../../lib/privacy', () => ({ maskMoney: (t: string, on: boolean) => (on ? '•••••' : t), usePrivacyMoney: () => m.privMoney }));
vi.mock('../../lib/contract-names', () => ({ realizedLookupCode: (c: string) => c, useContractName: (_c: string, known: string | null) => known }));

import type { RealizedPnlResult, RealizedPnlRow } from '../../lib/account-pnl';
import { dayIndexAt, RealizedStatsView, SYMBOLS_SHOWN } from './realized-stats-view';

const row = (code: string, pnl: number, date: string) =>
    ({ id: 1, code, quantity: 1, pnl, date, dseq: '', price: 1, pr_ratio: 0, cond: 'Cash', seqno: '', market: 'S', accountKey: 'A:1' }) as RealizedPnlRow;
const resultOf = (rows: RealizedPnlRow[], total = rows.reduce((s, r) => s + r.pnl, 0)) =>
    ({ rows, markets: [{ market: 'S', accountKey: 'A:1', total, source: 'sum' }] }) as unknown as RealizedPnlResult;

let view: ReactTestRenderer;
const all = (id: string) => view.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => all(id)[0]!;
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
async function render(result: RealizedPnlResult) {
    await act(async () => { view = create(createElement(RealizedStatsView, { result, range: { begin: '2026-12-01', end: '2026-12-24' }, nameAt: () => null })); });
}
const press = async (key: string) => { await act(async () => { one('pnl-day-chart').props.onKeyDown({ key, preventDefault() {} }); }); };

const RESULT = resultOf([row('2330', 12_345, '20261224'), row('2317', -6_789, '20261222'), row('2330', 1_111, '20261221')]);

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); m.privMoney = false; });
afterEach(async () => { await act(async () => view.unmount()); vi.unstubAllGlobals(); });

it('列出涵蓋期間、勝率與平均；明細完整時沒有不完整的說明', async () => {
    await render(RESULT);
    expect(text(one('pnl-stats-range'))).toContain('2026-12-01 ～ 2026-12-24');
    expect(text(one('pnl-win-rate'))).toBe('67%（2 賺 1 賠）');
    expect(text(one('pnl-avg-win'))).toBe('+$6,728');
    expect(text(one('pnl-avg-loss'))).toBe('−$6,789');
    expect(all('pnl-stats-partial')).toHaveLength(0);
});

it('明細和合計對不上時說明統計不完整', async () => {
    await render(resultOf([row('2330', 100, '20261224')], 9_000));
    expect(all('pnl-stats-partial')).toHaveLength(1);
});

it('每日長條：預設最後一天，左右鍵換天；賠的長條在零線以下', async () => {
    await render(RESULT);
    expect(all('pnl-day-bar')).toHaveLength(3);
    expect(text(one('pnl-day-readout'))).toContain('+$12,345');
    await press('ArrowLeft');
    expect(text(one('pnl-day-readout'))).toContain('−$6,789');
    expect(one('pnl-day-chart').props['aria-valuetext']).toContain('−$6,789');
    expect(all('pnl-day-bar')[1]!.props.style).toHaveProperty('top');
    expect(all('pnl-day-bar')[0]!.props.style).toHaveProperty('bottom');
});

it('遮蔽金額：畫面、每日清單與無障礙文字都沒有金額', async () => {
    m.privMoney = true;
    await render(RESULT);
    await act(async () => { one('pnl-days-toggle').props.onClick(); });
    const out = JSON.stringify(view.toJSON());
    expect(out).toContain('•••••');
    expect(out).not.toMatch(/\$|12,345|6,789|1,111|12345|6789/);
});

it('每檔合計先列前幾檔，按了才全部列出', async () => {
    await render(resultOf(Array.from({ length: SYMBOLS_SHOWN + 2 }, (_, i) => row(`110${i}`, 100 + i, '20261224'))));
    expect(all('pnl-symbol-row')).toHaveLength(SYMBOLS_SHOWN);
    await act(async () => { one('pnl-symbols-toggle').props.onClick(); });
    expect(all('pnl-symbol-row')).toHaveLength(SYMBOLS_SHOWN + 2);
});

it('點的位置換成第幾天', () => {
    expect([dayIndexAt(0, 300, 3), dayIndexAt(150, 300, 3), dayIndexAt(300, 300, 3), dayIndexAt(-5, 300, 3), dayIndexAt(10, 0, 3)]).toEqual([0, 1, 2, 0, 2]);
});
