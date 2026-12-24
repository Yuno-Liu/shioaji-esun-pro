// 期權的到期日與可用保證金（台北日期，不受裝置時區影響）
import { expect, it } from 'vitest';
import type { TradingState } from '../../lib/trading-state';
import type { Account } from '../../lib/types/portfolio';
import { availableMargin, expiryText } from './ticket-futures';

const c = { code: 'TXFA7', target_code: null, last_trading_date: '2027/01/20', delivery_date: '2027-01-21' };
const tpe = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h - 8);

it('最後交易日與剩餘天數，以台北日期換日', () => {
    expect(expiryText(c, tpe(12, 24, 10))).toBe('2027/01/20・剩 27 天');
    expect(expiryText(c, tpe(12, 24, 23))).toBe('2027/01/20・剩 27 天');
    expect(expiryText(c, tpe(12, 25, 0))).toBe('2027/01/20・剩 26 天');
    expect(expiryText(c, Date.UTC(2027, 0, 20, 10))).toBe('2027/01/20・今日到期');
    expect(expiryText(c, Date.UTC(2027, 0, 20, 16))).toBe('2027/01/20・已到期');
});

it('沒有最後交易日用交割日；都沒有、格式不對或近月還沒換月：不顯示', () => {
    expect(expiryText({ ...c, last_trading_date: undefined }, tpe(12, 24, 10))).toContain('2027/01/21');
    expect(expiryText({ ...c, last_trading_date: '', delivery_date: '202701' }, tpe(12, 24, 10))).toBeNull();
    expect(expiryText({ ...c, code: 'TXFR1', target_code: 'TXFL6', last_trading_date: '2026/12/16' }, tpe(12, 24, 10))).toBeNull();
});

const F = { account_type: 'F', broker_id: 'f', account_id: '2' } as Account;
const margin = { available_margin: 123_456, equity: 200_000, initial_margin: 1, today_balance: 1 };
const state = (funds: object[], needsReconcile = false) => ({ funds, queries: { account: { needsReconcile } } }) as unknown as TradingState;

it('可用保證金只看下單帳戶，附台北時間；更新失敗時說明', () => {
    const updatedAt = tpe(12, 24, 9);
    const other = { account: { ...F, account_id: '9' }, margin: { ...margin, available_margin: 9 }, updatedAt };
    expect(availableMargin(state([other, { account: F, margin, updatedAt }]), F, false)).toEqual({ value: '$123,456', note: '12/24 09:00 的資料' });
    expect(availableMargin(state([{ account: F, margin, updatedAt, error: 'x' }]), F, false).note).toBe('12/24 09:00 的資料，之後沒有更新成功');
    expect(availableMargin(state([{ account: F, margin, updatedAt }], true), F, false).note).toContain('沒有更新成功');
    expect(availableMargin(state([other]), F, false).value).toBeNull();
    expect(availableMargin(state([other]), undefined, false).value).toBeNull();
});

it('模擬環境全 0 是沒有資料，不顯示 0 元', () => {
    const zero = { available_margin: 0, equity: 0, initial_margin: 0, today_balance: 0 };
    expect(availableMargin(state([{ account: F, margin: zero, updatedAt: 1 }]), F, true)).toEqual({ value: null, note: '模擬環境沒有保證金資料' });
    expect(availableMargin(state([{ account: F, margin: zero, updatedAt: 1 }]), F, false).value).toBe('$0');
});
