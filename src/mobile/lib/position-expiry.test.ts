// 期權到期日與剩餘天數（台北日期；不看執行環境的時區）
import { expect, it, vi } from 'vitest';

vi.mock('../../lib/trading-state', () => ({ RECONCILE_REASON_LABELS: {} }));

import { expiryText } from './position-text';

const at = (day: number, h: number, mi = 0) => Date.UTC(2026, 11, day, h - 8, mi);

it('剩餘天數以台北日期算；最後交易日優先於交割日', () => {
    const c = { last_trading_date: '2026/12/30', delivery_date: '2026-12-31' };
    expect(expiryText(c, at(24, 11))).toBe('12/30・剩 6 天');
    expect(expiryText(c, at(24, 0, 30))).toBe('12/30・剩 6 天'); // UTC 還是前一天
    expect(expiryText({ delivery_date: '2027-01-20' }, at(24, 11))).toBe('1/20・剩 27 天');
});

it('當天收盤前是今日到期，之後是已到期；沒有日期寫未知，不猜', () => {
    const c = { last_trading_date: '20261230' };
    expect(expiryText(c, at(30, 13, 44))).toBe('12/30・今日到期');
    expect(expiryText(c, at(30, 13, 45))).toBe('12/30・已到期');
    expect(expiryText(c, at(31, 9))).toBe('12/30・已到期');
    expect(expiryText(undefined, at(24, 11))).toBe('未知');
    expect(expiryText({ last_trading_date: '' }, at(24, 11))).toBe('未知');
});
