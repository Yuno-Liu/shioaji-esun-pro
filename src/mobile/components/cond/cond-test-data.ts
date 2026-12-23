// 條件單手機畫面測試共用的資料（只給 *.test.ts(x) 匯入）
import type { CondFailure } from '../../../cond/client/api';
import type { CondSnapshot } from '../../../cond/client/store';
import {
    DEFAULT_LIMITS, FIRST_BATCH_FEATURES,
    type AccountView, type CancelIntent, type ConfirmOffer, type ContractRef, type EngineStatus, type Leaf, type OrderPreview, type OrderRow, type Plan, type PlanView, type ResolvedOrder, type SendIntent,
} from '../../../cond/core/model';
import type { ContractInfo } from '../../../lib/types/contract';

/** 2026-12-23（週三）台北 10:00 */
export const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);
export const REF: ContractRef = { securityType: 'STK', exchange: 'TSE', code: '2330', targetCode: null, name: '台積電' };
export const INFO = {
    region: 'TW', exchange: 'TSE', code: '2330', security_type: 'STK', target_code: null, name: '台積電', currency: 'TWD',
    limit_up: 1100, limit_down: 900, reference: 1000, day_trade: 'Yes', update_date: '2026/12/23', category: '24',
    margin_trading_balance: 0, short_selling_balance: 0,
} as unknown as ContractInfo;
export const ACCOUNT: AccountView = { account: { broker: 'sinopac', kind: 'S', key: 'key-sim', mask: '***456' }, env: 'simulation', usable: true };

export function status(over: Partial<EngineStatus> = {}): EngineStatus {
    return {
        rev: 7, get now() { return Date.now(); }, ready: true, version: 'test', schema: 1, send: 'simulation', env: 'simulation', instanceId: 'i1',
        exposure: { bind: 'loopback', basicAuth: false, serverNames: false, writable: true },
        pausedAll: { on: false, reason: null, at: null }, entryStopped: { on: false, reason: null },
        safeMode: false, webReachable: true, clockSkewMs: 0, feed: [], limits: DEFAULT_LIMITS,
        usage: { entriesToday: 0, entryAmountToday: 0, exitsToday: 0, activePlans: 0, watchedSymbols: 0 },
        features: [...FIRST_BATCH_FEATURES], accounts: [ACCOUNT], browsers: [], attention: 0, unprotected: [], ...over,
    };
}
export const stopLeaf: Leaf = { id: 'c1', kind: 'price', contract: REF, params: { mode: 'touchLte', price: 950 }, latchSec: 0 };

export function plan(over: Partial<Plan> = {}): Plan {
    return {
        id: 'p1', rev: 3, env: 'simulation', account: ACCOUNT.account, contract: REF, status: 'armed', reason: null, askUntil: null, result: null,
        validity: { kind: 'today', endAt: Date.UTC(2026, 11, 23, 5, 30), session: 'day' }, rule: { all: [stopLeaf] }, onFire: 'send',
        action: { side: 'Sell', intent: 'exit', lot: 'Common', quantity: 'allClosable', cond: 'Cash', daytradeShort: false, price: { kind: 'market' }, tif: 'IOC', guard: { min: null, max: null } },
        protect: null, group: null, replaces: null, note: '', digest: 'dg', createdAt: NOW, updatedAt: NOW,
        inputGuard: { min: null, max: null }, alert: null, lastClose: null, ...over,
    };
}
export const view = (over: Partial<Plan> = {}, rest: Partial<PlanView> = {}): PlanView => ({
    plan: plan(over), leaves: [{ leafId: 'c1', value: 'false', askFirst: null, observed: 1000, reason: null, asOf: NOW }], intents: [], cancels: [], ...rest,
});
export const order: ResolvedOrder = { contract: REF, side: 'Sell', lot: 'Common', quantity: 3, cond: 'Cash', daytradeShort: false, priceType: 'MKT', price: 0, tif: 'IOC', ocType: null };
export function intent(over: Partial<SendIntent> = {}): SendIntent {
    return {
        key: 'p1#1#1', planId: 'p1', attempt: 1, legNo: 1, intent: 'exit', position: { env: 'simulation', accountKey: 'key-sim', code: '2330', cond: 'Cash', exitSide: 'Sell' },
        order, tag: 'c00001', epoch: 1, instanceId: 'i1', knownOrders: [], dispatch: 'accepted', ref: null,
        progress: { filled: 0, cancelled: 0, fills: {}, terminal: false, terminalKind: null, reserved: false }, error: null, preparedAt: NOW, dispatchedAt: NOW, watchTagUntil: null, ...over,
    };
}
export const cancel = (status: CancelIntent['status'], over: Partial<CancelIntent> = {}): CancelIntent => ({ key: 'x1', intentKey: 'p1#1#1', cause: 'user', status, at: NOW, ...over });
export const row: OrderRow = {
    ref: { broker: 'sinopac', tradeId: 't9', instanceId: 'i1', seqno: '1', ordno: 'A1', orderDate: '2026-12-23' }, accountKey: 'key-sim', tag: null, code: '2330', side: 'Sell', lot: 'Common',
    price: 0, quantity: 3, filled: 0, cancelled: 0, terminal: false, placedAt: NOW,
};
export const preview = (over: Partial<OrderPreview> = {}): OrderPreview => ({
    plan: plan({ id: 'new', status: 'draft' }), sentence: '台積電跌到 950 元以下，就用市價賣出全部', orders: [order], worstAmount: 2_700_000,
    leaves: [{ leafId: 'c1', value: 'false', askFirst: null, observed: 1000, reason: null, asOf: NOW }],
    closable: { position: intent().position, held: 3000, otherWorking: 0, engineReserved: 0, available: 3000, oddShares: 0 }, warnings: [], ...over,
});
export const offer = (over: Partial<ConfirmOffer> = {}): ConfirmOffer => ({
    planId: 'p1', rev: 3, env: 'simulation', instanceId: 'i1', orders: [order], priceRange: { min: 900, max: 1100 }, lastPrice: 948, expiresAt: Date.now() + 30_000, confirmDigest: 'cd1', ...over,
});

export const unreachable: CondFailure = { kind: 'unreachable', cause: 'gateway', status: 502 };
export const notDeployed: CondFailure = { kind: 'unreachable', cause: 'notDeployed', status: 404 };
export const unknownOutcome: CondFailure = { kind: 'unknownOutcome', cause: 'timeout', status: null };
export const rejected = (code: Extract<CondFailure, { kind: 'rejected' }>['code'], message = '伺服器拒絕'): CondFailure => ({ kind: 'rejected', code, status: 409, message });
export const ok = <T>(value: T) => ({ ok: true as const, value });
export const fail = (failure: CondFailure) => ({ ok: false as const, failure });

export const snap = (over: Partial<CondSnapshot> = {}): CondSnapshot => ({ connection: 'ok', deployed: true, status: status(), plans: [], dataAt: NOW, stale: false, failure: null, ...over });
