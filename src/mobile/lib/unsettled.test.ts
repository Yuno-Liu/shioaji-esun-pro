// 還沒有確定結果的動作：結果未知要等「之後才開始」的委託讀取成功；卡住的請求不會永遠擋住提示，但仍防重送
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const s = { loading: false, updatedAt: 1 as number | null };
    return {
        s, listeners,
        publish(next: Partial<typeof s>) { Object.assign(s, next); for (const l of [...listeners]) l(); },
    };
});
vi.mock('../../lib/trading-state', () => ({
    getTradingState: () => ({ loading: m.s.loading, queries: { orders: { updatedAt: m.s.updatedAt } } }),
    subscribeTradingState: (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; },
}));

import { anyUnsettled, holdUntilOrdersRead, isUnsettled, resetUnsettledForTest, subscribeUnsettled, trackUnsettled } from './unsettled';

/** 一次讀取：開始 → 結束（at 是完成時間；讀取失敗時 updatedAt 不變） */
const read = (at?: number | null) => {
    m.publish({ loading: true });
    m.publish({ loading: false, ...(at === undefined ? {} : { updatedAt: at }) });
};

beforeEach(() => { vi.useFakeTimers(); Object.assign(m.s, { loading: false, updatedAt: 1 }); m.listeners.clear(); });
afterEach(() => { resetUnsettledForTest(); vi.useRealTimers(); });

it('結果未知：失敗的讀取、切換環境清空時間都不解除；讀取成功才解除並通知', () => {
    const changed = vi.fn();
    const off = subscribeUnsettled(changed);
    holdUntilOrdersRead();
    expect(anyUnsettled()).toBe(true);
    read();
    read(null);
    expect(anyUnsettled()).toBe(true);
    changed.mockClear();
    read(5);
    expect(anyUnsettled()).toBe(false);
    expect(changed).toHaveBeenCalled();
    expect(m.listeners.size).toBe(0);
    off();
});

it('結果未知時已經在讀的那一次不算，下一次才算', () => {
    m.publish({ loading: true });
    holdUntilOrdersRead();
    m.publish({ loading: false, updatedAt: 5 });
    expect(anyUnsettled()).toBe(true);
    read(9);
    expect(anyUnsettled()).toBe(false);
});

it('送出中：讀取成功也不解除；超過 slowMs 之後才開始的讀取會解除提示，但仍防重送到請求結束', () => {
    const settled = trackUnsettled('amend', 'o1', 20_000);
    read(5);
    m.publish({ loading: true });
    vi.advanceTimersByTime(20_000);
    m.publish({ loading: false, updatedAt: 6 });
    expect(anyUnsettled()).toBe(true);
    read(7);
    expect(anyUnsettled()).toBe(false);
    expect(isUnsettled('amend', 'o1')).toBe(true);
    expect(isUnsettled('cancel', 'o1')).toBe(false);
    settled();
    expect(isUnsettled('amend', 'o1')).toBe(false);
});

it('同一筆登記兩次要各自結束；release 重複呼叫沒有作用；結束後不再訂閱交易狀態', () => {
    const a = trackUnsettled('amend', 'o1', 20_000);
    const b = trackUnsettled('amend', 'o1');
    vi.advanceTimersByTime(20_000);
    a();
    a();
    expect(isUnsettled('amend', 'o1')).toBe(true);
    expect(m.listeners.size).toBe(0);
    b();
    expect(anyUnsettled()).toBe(false);
});
