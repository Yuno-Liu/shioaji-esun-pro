// QuoteRow 的美股用法：rowKey（data-code、回呼、行情探針用連動鍵，畫面仍顯示代碼）、resolveView（整列顯示由呼叫端推算：
// 價格位數、「昨收」不著色、meta／ariaNote）；marketTag「美」、tradableContract 對美股回 false（不顯示下單鍵、放佔位）。
// 不給新 props 時的行為由 quote-row.test.tsx 涵蓋（未修改）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../motion/haptics', () => ({ haptic: vi.fn(() => false) }));

import { fmtCompactInt } from '../lib/num-format';
import { usRowView } from '../lib/us-row-view';
import * as wlStyles from '../styles/watchlist.css';
import { marketTag, QuoteRow, tradableContract, type QuoteRowProps, type RowQuoteView } from './quote-row';

let view: ReactTestRenderer | undefined;
const onOpen = vi.fn();
const onTicket = vi.fn();
const base: QuoteRowProps = {
    testPrefix: 'watch',
    code: 'AAPL',
    rowKey: 'US:AAPL',
    name: 'Apple',
    tag: '美',
    tradable: false,
    index: 0,
    tracker: { supported: false, observe: () => () => undefined, disconnect: () => undefined },
    metric: 'pct',
    spark: true,
    sparkContract: null,
    punished: false,
    onOpen,
    onTicket,
};
async function render(over: Partial<QuoteRowProps> = {}) {
    await act(async () => { view = create(createElement('ul', null, createElement(QuoteRow, { ...base, ...over }))); });
}
const all = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    onOpen.mockClear();
    onTicket.mockClear();
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('marketTag／tradableContract：美股', () => {
    it('region US →「美」（指數「指」）、不可下單；台股不變', () => {
        expect(marketTag({ security_type: 'STK', exchange: 'NASDAQ', region: 'US' })).toBe('美');
        expect(marketTag({ security_type: 'IND', exchange: 'NASDAQ', region: 'US' })).toBe('指');
        expect(marketTag({ security_type: 'STK', exchange: 'TSE' })).toBe('市');
        expect(tradableContract({ security_type: 'STK', region: 'US' })).toBe(false);
        expect(tradableContract({ security_type: 'STK' })).toBe(true);
        expect(tradableContract({ security_type: 'IND' })).toBe(false);
    });
});

describe('QuoteRow：rowKey 與 resolveView', () => {
    it('data-code 與回呼、行情探針用 rowKey，畫面顯示 code；沒有下單鍵（佔位）；走勢空白 na', async () => {
        const probeCodes: string[] = [];
        const Probe = ({ code }: { code: string }) => { probeCodes.push(code); return null; };
        await render({ probe: Probe });
        const li = view!.root.find(n => n.type === 'li');
        expect(li.props['data-code']).toBe('US:AAPL');
        expect(textOf(all('watch-code')[0]!)).toBe('AAPL');
        expect(textOf(all('watch-market')[0]!)).toBe('美');
        expect(all('watch-row-ticket')).toHaveLength(0);
        expect(all('watch-row-ticket-spacer')).toHaveLength(1);
        expect(all('watch-spark-blank')[0]!.props['data-spark']).toBe('na');
        expect(probeCodes).toContain('US:AAPL');
        expect(probeCodes).not.toContain('AAPL');
        await act(async () => { all('watch-row-button')[0]!.props.onClick(); });
        expect(onOpen).toHaveBeenCalledWith('US:AAPL');
        expect(all('watch-row-button')[0]!.props['aria-label']).toMatch(/^AAPL Apple 美股，/);
    });

    it('可交易的列給 rowKey 時，快速下單鍵回呼也用 rowKey', async () => {
        await render({ code: '2330', rowKey: 'K-2330', tradable: true, tag: '市' });
        await act(async () => { all('watch-row-ticket')[0]!.props.onClick(); });
        expect(onTicket).toHaveBeenCalledWith('K-2330');
    });

    it('resolveView：自訂格式、changeNote（不著色、無障礙名稱用它）、meta 與 ariaNote', async () => {
        const seen: unknown[] = [];
        const v: RowQuoteView = {
            close: 0.5123, dir: 'flat', simtrade: false, fmt: (x: number) => x.toFixed(4), changeNote: '昨收',
            meta: createElement('span', { 'data-testid': 'watch-us-ext' }, '盤前 0.5200 +1.50%'), ariaNote: '盤前 0.5200 +1.50%',
        };
        await render({ resolveView: q => { seen.push(q); return v; }, staticView: { close: 1, dir: 'up', simtrade: false } });
        expect(seen.length).toBeGreaterThan(0);
        expect(textOf(all('watch-price')[0]!)).toBe('0.5123');
        const change = all('watch-change')[0]!;
        expect(textOf(change)).toBe('昨收');
        expect(change.props.className).toContain(wlStyles.tone.flat);
        expect(textOf(all('watch-us-ext')[0]!)).toBe('盤前 0.5200 +1.50%');
        const label = all('watch-row-button')[0]!.props['aria-label'] as string;
        expect(label).toContain('0.5123，昨收');
        expect(label).toContain('，盤前 0.5200 +1.50%');
    });

    it('resolveView：總量指標時照常顯示總量，「昨收」標示保留在總量前（不著色）', async () => {
        await render({ metric: 'vol', resolveView: () => ({ close: 190, dir: 'up', simtrade: false, vol: 1234567, changeNote: '昨收' }) });
        const change = all('watch-change')[0]!;
        expect(textOf(change)).toBe(`昨收 ${fmtCompactInt(1234567)}`);
        expect(change.props.className).toContain(wlStyles.tone.flat);
    });

    it('總量指標＋只有合約參考價（source reference、沒有量）：第二行仍顯示「參考價」（設計 §4），不是「—」', async () => {
        const ref = usRowView({ us_reference: '190' }, undefined, undefined, { phase: 'regular', date: '2026-11-24', lastPost: '2026-11-23' });
        expect(ref.source).toBe('reference');
        await render({ metric: 'vol', resolveView: () => ref });
        expect(textOf(all('watch-price')[0]!)).toBe('190.00');
        expect(textOf(all('watch-change')[0]!)).toBe('參考價');
    });

    it('沒有 changeNote（台股）：總量指標只顯示總量，沒有總量時「—」', async () => {
        await render({ metric: 'vol', resolveView: () => ({ close: 190, dir: 'up', simtrade: false, vol: 1234567 }) });
        expect(textOf(all('watch-change')[0]!)).toBe(fmtCompactInt(1234567));
        await act(async () => view?.unmount());
        await render({ metric: 'vol', resolveView: () => ({ close: 190, dir: 'up', simtrade: false }) });
        expect(textOf(all('watch-change')[0]!)).toBe('—');
    });
});
