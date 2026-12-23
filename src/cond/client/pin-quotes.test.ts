// 釘住引擎監看的行情：讀不到清單就保留、明確不在清單才放開、剛建立的條件有保留期限
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractRef } from '../core/model';

const m = vi.hoisted(() => ({ pinned: [] as string[] }));
vi.mock('../../lib/quote-ownership', () => ({
    pinQuote: (c: { code: string; target_code: string | null }, type: string) => {
        const key = `${c.target_code || c.code}:${type}`;
        m.pinned.push(key);
        return () => { m.pinned.splice(m.pinned.indexOf(key), 1); };
    },
}));

import { recordEngineList, resetEngineLinkForTest } from './engine-link';
import { NEW_PIN_HOLD_MS, pinPlanQuotes, resetPinQuotesForTest, startPinQuotes } from './pin-quotes';

const c = (code: string, over: Partial<ContractRef> = {}): ContractRef => ({ securityType: 'STK', exchange: 'TSE', code, targetCode: null, name: code, ...over });
const list = (watched: ContractRef[]) => recordEngineList({ requestedAt: Date.now(), watched, engineExits: [], conflicts: [], pausedAll: false, safeMode: false });

beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 23, 2, 0) });
    vi.stubGlobal('localStorage', undefined);
    m.pinned = [];
    resetEngineLinkForTest();
    resetPinQuotesForTest();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('pin-quotes', () => {
    it('清單裡的商品釘住成交與五檔，指數釘住 Quote；重複的清單不重複釘', () => {
        startPinQuotes();
        list([c('2330'), c('001', { securityType: 'IND' })]);
        list([c('2330'), c('001', { securityType: 'IND' })]);
        expect(m.pinned).toEqual(['2330:Tick', '2330:BidAsk', '001:Quote']);
    });

    it('讀不到清單（沒有新的回應）時一直保留；明確不在清單才放開', () => {
        startPinQuotes();
        list([c('2330'), c('2317')]);
        vi.advanceTimersByTime(24 * 3600_000);
        expect(m.pinned).toHaveLength(4);
        list([c('2317')]);
        expect(m.pinned).toEqual(['2317:Tick', '2317:BidAsk']);
    });

    it('建立條件前先釘住：從未連上引擎也保留；期限內的清單還沒有它不會放開', () => {
        startPinQuotes();
        pinPlanQuotes(c('2454'));
        list([]);
        expect(m.pinned).toHaveLength(2);
        vi.advanceTimersByTime(NEW_PIN_HOLD_MS + 1);
        expect(m.pinned).toHaveLength(2);
        list([c('2454')]);
        expect(m.pinned).toHaveLength(2);
        list([]);
        expect(m.pinned).toHaveLength(0);
    });

    it('期貨連續月與實際月份分開辨識', () => {
        startPinQuotes();
        list([c('TXFR1', { securityType: 'FUT', exchange: 'TAIFEX', targetCode: 'TXFA7' })]);
        expect(m.pinned).toEqual(['TXFA7:Tick', 'TXFA7:BidAsk']);
    });
});
