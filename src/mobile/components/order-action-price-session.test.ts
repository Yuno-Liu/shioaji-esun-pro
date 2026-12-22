// 改價的漲跌停檢查與時段（上游 #659）：選擇權不拿日盤的漲跌停擋，股票照舊以漲跌停擋，期貨不檢查
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trade } from '../../lib/types/order';

vi.mock('../../lib/risk', () => ({ checkOrderAllowed: () => null, useRiskSettings: () => ({}), dailyLossLimitReached: () => false }));
vi.mock('../../lib/tick-bands', () => ({ bandTickFor: () => undefined, prefetchTickBands: () => undefined }));

import { priceProblem } from './order-action-sheet';

const trade = (security_type: string) => ({
    contract: { code: 'X', security_type, exchange: security_type === 'STK' ? 'TSE' : 'TAIFEX' },
    order: { id: 'o', price: 200, account: { account_type: security_type === 'STK' ? 'S' : 'F', broker_id: '9A95' } },
    status: { modified_price: 0 },
}) as unknown as Trade;
const contract = (security_type: string) => ({ code: 'X', security_type, exchange: 'TAIFEX', tick: 1, limit_up: 220, limit_down: 180, update_date: '2026/12/23' }) as never;

afterEach(() => { vi.useRealTimers(); });

describe('priceProblem', () => {
    it.each([['日盤', 10], ['夜盤', 20]])('%s', (_n, hour) => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.UTC(2026, 11, 23, hour - 8));
        expect(priceProblem(trade('OPT'), contract('OPT'), 300)).toBeNull();
        expect(priceProblem(trade('FUT'), contract('FUT'), 300)).toBeNull();
        expect(priceProblem(trade('STK'), contract('STK'), 300)).toContain('超出漲跌停');
        expect(priceProblem(trade('STK'), contract('STK'), 210)).toBeNull();
    });
});
