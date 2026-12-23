// src/cond/server/schema.ts — fork：請求內容檢查。未知欄位、非有限數字、過長字串一律拒絕。
//
// 這裡只檢查形狀與型別；數值範圍、條件組合與功能是否開放由核心的 buildDraft 判斷。

import {
    MAX_LEAVES, REASONS, WARNINGS,
    type ApiRequest, type BrowserExit, type ContractRef, type Leaf, type LeafKind, type LeafParams, type PlanInput, type ReasonCode, type WarningCode,
} from '../core/model';
import { ApiFailure } from './api-error';

type Check<T> = (value: unknown, field: string) => T;

const bad = (field: string): never => { throw new ApiFailure('INVALID_INPUT', field); };

const str = (max: number, min = 1): Check<string> => (v, f) =>
    // 控制字元不該出現在任何欄位
    (typeof v === 'string' && v.length >= min && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : bad(f));
const pattern = (re: RegExp): Check<string> => (v, f) => (typeof v === 'string' && re.test(v) ? v : bad(f));
const num: Check<number> = (v, f) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e13 ? v : bad(f));
const int: Check<number> = (v, f) => (Number.isSafeInteger(v) ? v as number : bad(f));
const bool: Check<boolean> = (v, f) => (typeof v === 'boolean' ? v : bad(f));
const oneOf = <const T extends string>(...values: T[]): Check<T> => (v, f) => (values.includes(v as T) ? v as T : bad(f));
const nullable = <T>(check: Check<T>): Check<T | null> => (v, f) => (v === null ? null : check(v, f));
const list = <T>(check: Check<T>, max: number, min = 0): Check<T[]> => (v, f) =>
    (Array.isArray(v) && v.length >= min && v.length <= max ? v.map((item, i) => check(item, `${f}.${i}`)) : bad(f));

function obj<T>(shape: { [K in keyof T]-?: Check<T[K]> }): Check<T> {
    const keys = Object.keys(shape) as (keyof T & string)[];
    return (v, f) => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(f || 'body');
        const at = (key: string) => (f ? `${f}.${key}` : key);
        for (const key of Object.keys(v)) if (!keys.includes(key as keyof T & string)) bad(at(key));
        const out = {} as T;
        for (const key of keys) out[key] = shape[key]((v as Record<string, unknown>)[key], at(key));
        return out;
    };
}

const byKind = <T>(shapes: Record<string, Check<T>>): Check<T> => (v, f) => {
    const kind = (v as { kind?: unknown } | null)?.kind;
    const shape = typeof kind === 'string' && Object.hasOwn(shapes, kind) ? shapes[kind] : undefined;
    return shape ? shape(v, f) : bad(`${f}.kind`);
};

const id = pattern(/^[\w.:#-]{1,100}$/);
const code = pattern(/^[A-Z0-9/]{1,20}$/);
const accountKey = pattern(/^[0-9a-f]{16,64}$/);
const date = pattern(/^\d{4}-\d{2}-\d{2}$/);
const cmp = oneOf('gte', 'lte');
const book = oneOf('bid', 'ask');
const credit = oneOf('Cash', 'MarginTrading', 'ShortSelling');
const lot = oneOf('Common', 'IntradayOdd', 'Contract');

const contract = obj<ContractRef>({
    securityType: oneOf('STK', 'FUT', 'OPT', 'IND'),
    exchange: str(20, 0), code, targetCode: nullable(code), name: str(60, 0),
});

const params: { [K in LeafKind]: Check<LeafParams[K]> } = {
    bookLevel: obj<LeafParams['bookLevel']>({ book, price: num, cmp, volume: num, holdSec: num }),
    bookDrop: obj<LeafParams['bookDrop']>({ book, price: num, dropPct: num, windowSec: num, minBase: num }),
    bookRatio: obj<LeafParams['bookRatio']>({ cmp, ratio: num, holdSec: num }),
    price: obj<LeafParams['price']>({ mode: oneOf('touchGte', 'touchLte', 'crossUp', 'crossDown'), price: num }),
    changePct: obj<LeafParams['changePct']>({ cmp, pct: num }),
    trailing: obj<LeafParams['trailing']>({
        activateAt: nullable(num),
        giveback: obj<LeafParams['trailing']['giveback']>({ kind: oneOf('points', 'pct'), value: num }),
        direction: oneOf('fromHigh', 'fromLow'),
    }),
    limitOpen: obj<LeafParams['limitOpen']>({ limit: oneOf('up', 'down') }),
    largeTrade: obj<LeafParams['largeTrade']>({ volume: num, tickSide: oneOf('outer', 'inner', 'any') }),
    burst: obj<LeafParams['burst']>({ volume: num, windowSec: num }),
    dayExtreme: obj<LeafParams['dayExtreme']>({ extreme: oneOf('high', 'low') }),
    vwap: obj<LeafParams['vwap']>({ mode: oneOf('crossUp', 'crossDown') }),
    flatten: obj<LeafParams['flatten']>({ time: pattern(/^([01]\d|2[0-3]):[0-5]\d$/) }),
    atTime: obj<LeafParams['atTime']>({ at: int }),
    dayVolume: obj<LeafParams['dayVolume']>({ volume: num }),
    positionPnl: obj<LeafParams['positionPnl']>({ cmp, unit: oneOf('amount', 'pct'), value: num }),
};

const leaf = byKind<Leaf>(Object.fromEntries((Object.keys(params) as LeafKind[]).map(kind => [kind, obj({
    id, kind: oneOf(kind), contract, params: params[kind] as Check<never>, latchSec: num,
}) as Check<unknown> as Check<Leaf>])));

const price = byKind<PlanInput['action']['price']>({
    limitOffset: obj({ kind: oneOf('limitOffset'), base: oneOf('trigger', 'last', 'bid1', 'ask1'), ticks: int }),
    fixed: obj({ kind: oneOf('fixed'), price: num }),
    market: obj({ kind: oneOf('market') }),
    limitUp: obj({ kind: oneOf('limitUp') }),
    limitDown: obj({ kind: oneOf('limitDown') }),
});
const offset = obj<NonNullable<NonNullable<PlanInput['protect']>['stop']>>({ kind: oneOf('price', 'points', 'pct'), value: num });

const planInput = obj<PlanInput>({
    accountKey, contract,
    rule: obj<PlanInput['rule']>({ all: list(leaf, MAX_LEAVES, 1) }),
    onFire: oneOf('send', 'ask'),
    action: obj<PlanInput['action']>({
        side: oneOf('Buy', 'Sell'), intent: oneOf('entry', 'exit'), lot,
        quantity: (v, f) => (v === 'allClosable' ? v : int(v, f)),
        cond: credit, daytradeShort: bool, price, tif: oneOf('ROD', 'IOC', 'FOK'),
        guard: obj<PlanInput['action']['guard']>({ min: nullable(num), max: nullable(num) }),
    }),
    validity: byKind<PlanInput['validity']>({
        today: obj({ kind: oneOf('today') }),
        date: obj({ kind: oneOf('date'), date, session: oneOf('day', 'night') }),
    }),
    protect: nullable(obj<NonNullable<PlanInput['protect']>>({ stop: nullable(offset), take: nullable(offset), trail: nullable(offset), exitPrice: price })),
    note: str(200, 0),
});

const browserExit = obj<BrowserExit>({
    id: str(100), source: oneOf('trigger', 'bracket', 'flatten', 'pending'), env: oneOf('simulation', 'production'), accountKey,
    code: nullable(code), side: nullable(oneOf('Buy', 'Sell')), lot: nullable(lot), cond: nullable(credit),
});

const reasons = Object.keys(REASONS) as ReasonCode[];
const warnings = Object.keys(WARNINGS) as WarningCode[];
const rev = obj<{ rev: number }>({ rev: int });
const empty = obj<Record<string, never>>({});

const wholeNumber = (v: string | null, field: string): number | undefined => {
    if (v === null) return undefined;
    return /^\d{1,15}$/.test(v) ? Number(v) : bad(field);
};
function onlyQuery(q: URLSearchParams, ...allowed: string[]): void {
    for (const key of q.keys()) if (!allowed.includes(key) || q.getAll(key).length > 1) bad(key);
}

export const query = {
    none(q: URLSearchParams): void { onlyQuery(q); },
    plans(q: URLSearchParams): ApiRequest<'GET /cond/v1/plans'> {
        onlyQuery(q, 'rev');
        return { rev: wholeNumber(q.get('rev'), 'rev') };
    },
    events(q: URLSearchParams): ApiRequest<'GET /cond/v1/events'> {
        onlyQuery(q, 'after');
        return { after: wholeNumber(q.get('after'), 'after') };
    },
    closable(q: URLSearchParams): ApiRequest<'GET /cond/v1/closable'> {
        onlyQuery(q, 'accountKey', 'code');
        return { accountKey: accountKey(q.get('accountKey'), 'accountKey'), code: code(q.get('code'), 'code') };
    },
};

export const pathId = (value: string): string => id(value, 'id');

export const body = {
    empty: (v: unknown) => empty(v, ''),
    rev: (v: unknown) => rev(v, ''),
    draft: (v: unknown) => obj<ApiRequest<'POST /cond/v1/drafts'>>({
        requestId: id, plans: list(planInput, 5, 1), group: oneOf('none', 'oco', 'ladder'), replaces: nullable(id),
    })(v, ''),
    arm: (v: unknown) => obj<ApiRequest<'POST /cond/v1/drafts/:id/arm'>>({
        digest: pattern(/^[0-9a-f]{64}$/), acknowledged: list(oneOf(...warnings), warnings.length),
    })(v, ''),
    resume: (v: unknown) => obj<ApiRequest<'POST /cond/v1/plans/:id/resume'>>({ rev: int, acknowledged: list(oneOf(...reasons), reasons.length) })(v, ''),
    confirm: (v: unknown) => obj<ApiRequest<'POST /cond/v1/plans/:id/confirm'>>({ confirmDigest: pattern(/^[0-9a-f]{64}$/) })(v, ''),
    resolve: (v: unknown) => obj<ApiRequest<'POST /cond/v1/plans/:id/resolve'>>({
        intentKey: id,
        decision: (d, f) => ((d as { result?: unknown } | null)?.result === 'found'
            ? obj<{ result: 'found'; tradeId: string }>({ result: oneOf('found'), tradeId: str(100) })(d, f)
            : obj<{ result: 'notSent' }>({ result: oneOf('notSent') })(d, f)),
    })(v, ''),
    cancelOrder: (v: unknown) => obj<ApiRequest<'POST /cond/v1/plans/:id/cancel-order'>>({ intentKey: id })(v, ''),
    pauseAll: (v: unknown) => obj<ApiRequest<'POST /cond/v1/pause-all'>>({ reason: oneOf('userPaused', 'riskLocked') })(v, ''),
    lease: (v: unknown) => obj<ApiRequest<'POST /cond/v1/leases'>>({
        clientId: pattern(/^(desktop|mobile)-[0-9a-f]{32}$/), label: str(80, 0), locked: bool, exits: nullable(list(browserExit, 200)),
    })(v, ''),
};
