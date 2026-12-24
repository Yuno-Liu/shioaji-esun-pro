// 下單面板的額度與費用：持倉隨成交重估（只有現價與損益改變）時不重繪；委託改變才重繪
import { createElement, Profiler } from 'react';
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { Account } from '../../../lib/types/portfolio';
import type { ContractInfo } from '../../../lib/types/contract';
import type { TicketFields } from '../../hooks/use-mobile-ticket';

const m = vi.hoisted(() => ({ state: {} as Record<string, unknown>, listeners: new Set<() => void>() }));
vi.mock('../../../lib/trading-state', async () => {
    const { useSyncExternalStore } = await import('react');
    const subscribeTradingState = (l: () => void) => { m.listeners.add(l); return () => { m.listeners.delete(l); }; };
    return { getTradingState: () => m.state, subscribeTradingState, useTradingState: () => useSyncExternalStore(subscribeTradingState, () => m.state) };
});
vi.mock('../../../lib/risk', () => ({ dailyLossLimitReached: () => false }));
vi.mock('../../../lib/shioaji', () => ({ fetchTradingLimits: () => new Promise(() => undefined) }));

import { TicketInfo } from './ticket-info';

it('只有持倉現價與損益改變：不重繪；委託改變：重繪', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const publish = (patch: object) => act(async () => { m.state = { ...m.state, ...patch }; m.listeners.forEach(l => l()); });
    m.state = { positions: [{ code: '2330', last_price: 100, pnl: 0 }], trades: [], queries: { orders: { updatedAt: 1, needsReconcile: false } } };
    const contract = { code: '2330', security_type: 'STK', exchange: 'TSE', reference: 100 } as ContractInfo;
    const account = { account_type: 'S', broker_id: '9A95', account_id: '1', signed: true } as Account;
    const fields = { action: 'Buy', orderCond: 'Cash', orderLot: 'Common', priceType: 'LMT', priceText: '100', quantity: 1 } as unknown as TicketFields;
    let renders = 0;
    const info = createElement(TicketInfo, { contract, account, fields, isFutures: false, estimate: { value: 100_000, byLastPrice: false } });
    let view: ReturnType<typeof create>;
    await act(async () => { view = create(createElement(Profiler, { id: 'info', onRender: () => { renders++; } }, info)); });
    const before = renders;
    for (let i = 1; i <= 5; i++) await publish({ positions: [{ code: '2330', last_price: 100 + i, pnl: i }] });
    expect(renders).toBe(before);
    await publish({ trades: [{}].slice(1) });
    expect(renders).toBeGreaterThan(before);
    await act(async () => { view.unmount(); });
    vi.unstubAllGlobals();
});
