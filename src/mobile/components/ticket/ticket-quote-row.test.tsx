// 下單面板精簡報價（ticket-quote-row）：漲跌差額不吸附到現價級距（2026-11-13 稽核）
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';

const h = vi.hoisted(() => ({ quote: undefined as unknown }));
vi.mock('../../../hooks/use-stream', () => ({ useQuote: () => h.quote }));
// 手機的節流行情 hook 沿用上面的 useQuote 假實作（節流與篩選見 hooks/use-paced-quote.test.ts）
vi.mock('../../hooks/use-paced-quote', async importOriginal => {
    const { useQuote } = await import('../../../hooks/use-stream');
    return { ...await importOriginal<typeof import('../../hooks/use-paced-quote')>(), usePacedQuote: useQuote, useTickQuote: (code: string) => useQuote(code, { narrow: true }) };
});

import { TicketQuoteRow, ticketChangeText } from './ticket-quote-row';

const stock = { exchange: 'TSE', code: '2330', security_type: 'STK', name: '台積電', reference: 997, limit_up: 1095, limit_down: 898 } as ContractInfo;
let view: ReactTestRenderer | undefined;
const textOf = (n: ReactTestInstance): string => n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('ticketChangeText', () => {
    it('997 → 1000 是 +3（不是 +5）；99.9 → 100.5 是 +0.6；499.5 → 501 是 +1.5；下跌帶負號', () => {
        expect(ticketChangeText(stock, 1000, 3)).toBe('+3');
        expect(ticketChangeText(stock, 100.5, 0.6)).toBe('+0.6');
        expect(ticketChangeText(stock, 501, 1.5)).toBe('+1.5');
        expect(ticketChangeText(stock, 997, -3)).toBe('-3');
    });

    it('推不出參考價（沒有現價）時退回現價級距的格式', () => {
        expect(ticketChangeText(stock, null, 3)).toBe('3.00');
    });
});

describe('TicketQuoteRow', () => {
    it('參考 997、成交 1000：漲跌顯示 ▲+3', async () => {
        h.quote = { tick: { close: '1000', price_chg: '3', volume: 2, total_volume: 1234 } };
        await act(async () => { view = create(createElement(TicketQuoteRow, { contract: stock, snapshot: undefined, opened: 0 })); });
        const change = view!.root.find(n => n.props['data-testid'] === 'ticket-quote-change' && typeof n.type === 'string');
        expect(textOf(change)).toBe('▲+3 +0.30%');
        const vol = view!.root.find(n => n.props['data-testid'] === 'ticket-quote-volume' && typeof n.type === 'string');
        expect(textOf(vol)).toBe('單:2　總:1,234 張');
    });
});

describe('上一個時段的價（上游 #674、#659）', () => {
    const opened = Date.UTC(2026, 11, 23, 1); // 12/23 09:00
    const old = { date: '2026/12/22', time: '13:24:00', close: '1000', price_chg: '3', volume: 2, total_volume: 1234 };
    const at = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string').map(textOf);
    const show = (contract: ContractInfo) => act(async () => { view = create(createElement(TicketQuoteRow, { contract, snapshot: undefined, opened })); });

    it('已開盤還沒成交：顯示參考價與「等待成交」，不顯示昨天的成交、漲跌與量', async () => {
        h.quote = { tick: old, bidask: { date: '2026/12/23', time: '09:00:03' } };
        await show(stock);
        expect(at('ticket-quote-price')).toEqual(['997']);
        expect(at('ticket-quote-waiting')).toEqual(['等待成交']);
        expect(at('ticket-quote-change')).toEqual([]);
        expect(at('ticket-quote-volume')[0]).toContain('單:—　總:—');
    });

    it('今天的成交之後訂閱中斷過：不顯示它，等快照或新的成交', async () => {
        h.quote = { tick: { ...old, date: '2026/12/23', time: '10:01:00' }, tradeOld: true };
        await show(stock);
        expect(at('ticket-quote-price')).toEqual(['997']);
        expect(at('ticket-quote-waiting')).toEqual(['等待成交']);
    });

    it('沒有開盤的證據（假日）：照舊顯示最近的成交', async () => {
        h.quote = { tick: old };
        await show(stock);
        expect(at('ticket-quote-price')).toEqual(['▲1,000']);
        expect(at('ticket-quote-waiting')).toEqual([]);
    });

    it('選擇權夜盤沒有行情：不顯示日盤參考價', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 23, 12) });
        try {
            h.quote = undefined;
            await show({ ...stock, security_type: 'OPT', exchange: 'TAIFEX', update_date: '2026/12/23' } as ContractInfo);
            expect(at('ticket-quote-price')).toEqual(['—']);
        } finally {
            vi.useRealTimers();
        }
    });
});
