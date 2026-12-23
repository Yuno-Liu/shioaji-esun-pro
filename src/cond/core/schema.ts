// src/cond/core/schema.ts — fork：條件單 API 輸入驗證（引擎與瀏覽器共用）。
//
// 只檢查形狀與範圍：未知欄位、非有限數字、過長字串一律拒絕。功能是否開放、上限與可賣量由 draft.ts 判斷。
// 只匯入 model.ts 與 time.ts，瀏覽器可直接使用。

import type {
    Action, ApiRequest, ApiRoute, BrowserExit, ContractRef, Leaf, LeafKind, LeafParams, Offset, PlanInput, PriceSpec, ProtectSpec,
} from './model';
import { MAX_LEAVES, REASONS, WARNINGS, type ReasonCode, type WarningCode } from './model';
import { isRealDate, parseHhmm } from './time';

export type Parsed<T> = { ok: true; value: T } | { ok: false; code: 'INVALID_INPUT'; field: string; message: string };

class FieldError extends Error {
    constructor(readonly field: string, message: string) { super(message); }
}

type Parser<T> = (value: unknown, path: string) => T;
type Shape<T> = { [K in keyof T]-?: Parser<T[K]> };

const fail = (path: string, message: string): never => { throw new FieldError(path || 'body', message); };

function obj<T extends object>(shape: Shape<T>, optional: readonly (keyof T)[] = []): Parser<T> {
    return (value, path) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail(path, '必須是物件');
        const at = (k: string) => (path ? `${path}.${k}` : k);
        for (const k of Object.keys(value)) if (!Object.hasOwn(shape, k)) fail(at(k), '不認得的欄位');
        const out: Partial<T> = {};
        for (const k of Object.keys(shape) as (keyof T & string)[]) {
            if (!Object.hasOwn(value, k)) {
                if (optional.includes(k)) continue;
                fail(at(k), '缺少欄位');
            }
            out[k] = shape[k]((value as Record<string, unknown>)[k], at(k));
        }
        return out as T;
    };
}

const list = <T>(item: Parser<T>, min: number, max: number): Parser<T[]> => (value, path) => {
    if (!Array.isArray(value)) return fail(path, '必須是陣列');
    if (value.length < min || value.length > max) return fail(path, `必須是 ${min}～${max} 項`);
    return value.map((v, i) => item(v, `${path}[${i}]`));
};

const num = (min: number, max: number, integer = false): Parser<number> => (value, path) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fail(path, '必須是數字');
    if (value < min || value > max) return fail(path, `必須在 ${min}～${max} 之間`);
    if (integer && !Number.isSafeInteger(value)) return fail(path, '必須是整數');
    return value;
};
const int = (min: number, max: number) => num(min, max, true);

const text = (max: number, min = 0): Parser<string> => (value, path) => {
    if (typeof value !== 'string') return fail(path, '必須是文字');
    if (value.length < min || value.length > max) return fail(path, `長度必須是 ${min}～${max} 字`);
    for (const ch of value) if (ch < ' ' || ch === '\u007f') return fail(path, '不可包含控制字元');
    return value;
};
/** 代號、編號：只收英數與少數符號，不會被解讀成路徑或原型鍵 */
const token = (max: number): Parser<string> => (value, path) => {
    const s = text(max, 1)(value, path);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:|#@-]*$/.test(s)) return fail(path, '包含不允許的字元');
    return s;
};
const bool: Parser<boolean> = (value, path) => (typeof value === 'boolean' ? value : fail(path, '必須是 true 或 false'));
const oneOf = <const T extends string>(...values: T[]): Parser<T> => (value, path) =>
    (values.includes(value as T) ? (value as T) : fail(path, `必須是 ${values.join('、')} 其中之一`));
const nullable = <T>(p: Parser<T>): Parser<T | null> => (value, path) => (value === null ? null : p(value, path));
const either = <A, B>(is: (v: unknown) => boolean, a: Parser<A>, b: Parser<B>): Parser<A | B> => (v, path) => (is(v) ? a(v, path) : b(v, path));

function tagged<T extends { kind: string }>(cases: { [K in T['kind']]: Parser<Extract<T, { kind: K }>> }): Parser<T> {
    return (value, path) => {
        const kind = typeof value === 'object' && value !== null ? (value as { kind?: unknown }).kind : undefined;
        if (typeof kind !== 'string' || !Object.hasOwn(cases, kind)) return fail(`${path}.kind`, '不認得的種類');
        return (cases as unknown as Record<string, Parser<T>>)[kind]!(value, path);
    };
}

const price = num(0.01, 1_000_000);
const volume = int(1, 1_000_000_000);
const seconds = (max: number) => num(0, max);
const cmp = oneOf('gte', 'lte');
const book = oneOf('bid', 'ask');
const hhmm: Parser<string> = (value, path) => {
    const s = text(5, 5)(value, path);
    return parseHhmm(s) === null ? fail(path, '必須是 HH:mm') : s;
};
const date: Parser<string> = (value, path) => {
    const s = text(10, 10)(value, path);
    return isRealDate(s) ? s : fail(path, '必須是 YYYY-MM-DD');
};

const LEAF_PARAMS: { [K in LeafKind]: Parser<LeafParams[K]> } = {
    bookLevel: obj({ book, price, cmp, volume: int(0, 1_000_000_000), holdSec: seconds(3600) }),
    bookDrop: obj({ book, price, dropPct: num(1, 100), windowSec: num(1, 600), minBase: volume }),
    bookRatio: obj({ cmp, ratio: num(0.001, 1000), holdSec: seconds(3600) }),
    price: obj({ mode: oneOf('touchGte', 'touchLte', 'crossUp', 'crossDown'), price }),
    changePct: obj({ cmp, pct: num(-100, 1000) }),
    trailing: obj({
        activateAt: nullable(price),
        giveback: obj({ kind: oneOf('points', 'pct'), value: num(0.0001, 1_000_000) }),
        direction: oneOf('fromHigh', 'fromLow'),
    }),
    limitOpen: obj({ limit: oneOf('up', 'down') }),
    largeTrade: obj({ volume, tickSide: oneOf('outer', 'inner', 'any') }),
    burst: obj({ volume, windowSec: num(1, 600) }),
    dayExtreme: obj({ extreme: oneOf('high', 'low') }),
    vwap: obj({ mode: oneOf('crossUp', 'crossDown') }),
    flatten: obj({ time: hhmm }),
    atTime: obj({ at: int(0, 8_640_000_000_000_000) }),
    dayVolume: obj({ volume }),
    positionPnl: obj({ cmp, unit: oneOf('amount', 'pct'), value: num(-1e12, 1e12) }),
};

const contract: Parser<ContractRef> = obj({
    securityType: oneOf('STK', 'FUT', 'OPT', 'IND'),
    exchange: token(16),
    code: token(32),
    targetCode: nullable(token(32)),
    name: text(60),
});

const leaf: Parser<Leaf> = (value, path) => {
    const kind = typeof value === 'object' && value !== null ? (value as { kind?: unknown }).kind : undefined;
    if (typeof kind !== 'string' || !Object.hasOwn(LEAF_PARAMS, kind)) return fail(`${path}.kind`, '不認得的條件');
    return obj<Leaf>({
        id: token(40),
        kind: oneOf(kind as LeafKind),
        contract,
        params: LEAF_PARAMS[kind as LeafKind] as Parser<never>,
        latchSec: seconds(600),
    } as Shape<Leaf>)(value, path);
};

const priceSpec: Parser<PriceSpec> = tagged<PriceSpec>({
    limitOffset: obj({ kind: oneOf('limitOffset'), base: oneOf('trigger', 'last', 'bid1', 'ask1'), ticks: int(-500, 500) }),
    fixed: obj({ kind: oneOf('fixed'), price }),
    market: obj({ kind: oneOf('market') }),
    limitUp: obj({ kind: oneOf('limitUp') }),
    limitDown: obj({ kind: oneOf('limitDown') }),
});

const action: Parser<Action> = obj({
    side: oneOf('Buy', 'Sell'),
    intent: oneOf('entry', 'exit'),
    lot: oneOf('Common', 'IntradayOdd', 'Contract'),
    quantity: either(v => v === 'allClosable', oneOf('allClosable'), int(1, 1_000_000)),
    cond: oneOf('Cash', 'MarginTrading', 'ShortSelling'),
    daytradeShort: bool,
    price: priceSpec,
    tif: oneOf('ROD', 'IOC', 'FOK'),
    guard: obj({ min: nullable(price), max: nullable(price) }),
});

const offset: Parser<Offset> = obj({ kind: oneOf('price', 'points', 'pct'), value: num(0.0001, 1_000_000) });
const protect: Parser<ProtectSpec> = obj({ stop: nullable(offset), take: nullable(offset), trail: nullable(offset), exitPrice: priceSpec });

const planInput: Parser<PlanInput> = (value, path) => {
    const plan = obj<PlanInput>({
        accountKey: token(128),
        contract,
        rule: obj({ all: list(leaf, 1, MAX_LEAVES) }),
        onFire: oneOf('send', 'ask'),
        action,
        validity: tagged<PlanInput['validity']>({
            today: obj({ kind: oneOf('today') }),
            date: obj({ kind: oneOf('date'), date, session: oneOf('day', 'night') }),
        }),
        protect: nullable(protect),
        note: text(100),
    })(value, path);
    const at = (k: string) => (path ? `${path}.${k}` : k);
    const ids = plan.rule.all.map(l => l.id);
    if (new Set(ids).size !== ids.length) fail(at('rule.all'), '條件編號重複');
    const { min, max } = plan.action.guard;
    if (min !== null && max !== null && min > max) fail(at('action.guard'), '最低價不可高於最高價');
    return plan;
};

const reasonCode: Parser<ReasonCode> = (v, path) =>
    (typeof v === 'string' && Object.hasOwn(REASONS, v) ? (v as ReasonCode) : fail(path, '不認得的代碼'));
const warningCode: Parser<WarningCode> = (v, path) =>
    (typeof v === 'string' && Object.hasOwn(WARNINGS, v) ? (v as WarningCode) : fail(path, '不認得的代碼'));

const browserExit: Parser<BrowserExit> = obj({
    id: text(200, 1),
    source: oneOf('trigger', 'bracket', 'flatten', 'pending'),
    env: oneOf('simulation', 'production'),
    accountKey: token(128),
    code: nullable(token(32)),
    side: nullable(oneOf('Buy', 'Sell')),
    lot: nullable(oneOf('Common', 'IntradayOdd', 'Contract')),
    cond: nullable(oneOf('Cash', 'MarginTrading', 'ShortSelling')),
});

const empty: Parser<Record<string, never>> = obj({});
const rev = int(0, Number.MAX_SAFE_INTEGER);
const digest = text(128, 1);
const byRev = obj({ rev });

const decision: Parser<ApiRequest<'POST /cond/v1/plans/:id/resolve'>['decision']> = (value, path) => {
    const result = typeof value === 'object' && value !== null ? (value as { result?: unknown }).result : undefined;
    return result === 'found'
        ? obj({ result: oneOf('found'), tradeId: text(100, 1) })(value, path)
        : obj({ result: oneOf('notSent') })(value, path);
};

const REQUESTS: { [R in ApiRoute]: Parser<ApiRequest<R>> } = {
    'GET /cond/v1/status': empty,
    'GET /cond/v1/plans': obj<{ rev?: number }>({ rev }, ['rev']),
    'GET /cond/v1/plans/:id': empty,
    'GET /cond/v1/events': obj<{ after?: number }>({ after: rev }, ['after']),
    'GET /cond/v1/closable': obj({ accountKey: token(128), code: token(32) }),
    'POST /cond/v1/drafts': obj({
        requestId: token(100), plans: list(planInput, 1, 5), group: oneOf('none', 'oco', 'ladder'), replaces: nullable(token(100)),
    }),
    'POST /cond/v1/drafts/:id/arm': obj({ digest, acknowledged: list(warningCode, 0, 20) }),
    'POST /cond/v1/plans/:id/pause': byRev,
    'POST /cond/v1/plans/:id/resume': obj({ rev, acknowledged: list(reasonCode, 0, 20) }),
    'POST /cond/v1/plans/:id/cancel': byRev,
    'POST /cond/v1/plans/:id/confirm-offer': byRev,
    'POST /cond/v1/plans/:id/confirm': obj({ confirmDigest: digest }),
    'POST /cond/v1/plans/:id/acknowledge': byRev,
    'POST /cond/v1/plans/:id/resolve': obj({ intentKey: token(120), decision }),
    'POST /cond/v1/plans/:id/cancel-order': obj({ intentKey: token(120) }),
    'POST /cond/v1/pause-all': obj({ reason: oneOf('userPaused', 'riskLocked') }),
    'POST /cond/v1/resume-all': byRev,
    'POST /cond/v1/leases': obj({ clientId: token(100), label: text(100), locked: bool, entryBlocked: bool, exits: nullable(list(browserExit, 0, 500)) }),
    'POST /cond/v1/browsers/:id/dismiss': empty,
};

function run<T>(parser: Parser<T>, value: unknown): Parsed<T> {
    try {
        return { ok: true, value: parser(value, '') };
    } catch (e) {
        if (e instanceof FieldError) return { ok: false, code: 'INVALID_INPUT', field: e.field, message: e.message };
        throw e;
    }
}

/** 單一條件單的形狀檢查（建立精靈可逐步使用） */
export const parsePlanInput = (value: unknown): Parsed<PlanInput> => run(planInput, value);

/** 任一路由的請求內容；GET 的查詢參數要先轉成數字 */
export function parseRequest<R extends ApiRoute>(route: R, value: unknown): Parsed<ApiRequest<R>> {
    return run(REQUESTS[route] as unknown as Parser<ApiRequest<R>>, value);
}
