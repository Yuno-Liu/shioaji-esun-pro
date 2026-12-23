import { describe, expect, it } from 'vitest';
import { API_ERRORS } from './model';
import { parsePlanInput, parseRequest } from './schema';
import { leaf, planInput } from './test-kit';

const good = () => planInput([leaf('price', { mode: 'touchLte', price: 95 })]);
const field = (v: unknown) => { const r = parsePlanInput(v); return r.ok ? null : r.field; };

describe('輸入驗證', () => {
    it('合法內容原樣通過', () => {
        const input = good();
        expect(parsePlanInput(input)).toEqual({ ok: true, value: input });
        expect(API_ERRORS.INVALID_INPUT.http).toBe(400);
    });

    it('未知欄位、缺欄位、型別不符都指出位置', () => {
        expect(field({ ...good(), extra: 1 })).toBe('extra');
        const { note: _note, ...missing } = good();
        expect(field(missing)).toBe('note');
        expect(field({ ...good(), action: { ...good().action, side: 'buy' } })).toBe('action.side');
        expect(field(null)).toBe('body');
        expect(field([])).toBe('body');
        expect(field(JSON.parse('{"__proto__":{"a":1}}'))).toBe('__proto__');
    });

    it('非有限數字、超出範圍、非整數', () => {
        const withPrice = (price: unknown) => ({ ...good(), rule: { all: [{ ...good().rule.all[0], params: { mode: 'touchLte', price } }] } });
        for (const p of [Number.NaN, Infinity, '95', 0, -1, 1e9, null]) expect(field(withPrice(p))).toBe('rule.all[0].params.price');
        for (const quantity of [0, 1.5, -1, 'all', '1']) expect(field({ ...good(), action: { ...good().action, quantity } })).toBe('action.quantity');
    });

    it('過長字串、控制字元、過多條件、重複編號', () => {
        expect(field({ ...good(), note: 'x'.repeat(101) })).toBe('note');
        expect(field({ ...good(), note: 'a\nb' })).toBe('note');
        expect(field({ ...good(), accountKey: '../x' })).toBe('accountKey');
        const l = leaf('dayVolume', { volume: 1 });
        expect(field(planInput([l, l]))).toBe('rule.all');
        expect(field(planInput(Array.from({ length: 5 }, () => leaf('dayVolume', { volume: 1 }))))).toBe('rule.all');
        expect(field(planInput([]))).toBe('rule.all');
    });

    it('條件參數不可帶其他條件的欄位；時間與護欄檢查', () => {
        expect(field(planInput([{ ...leaf('dayVolume', { volume: 1 }), params: { volume: 1, price: 2 } } as never]))).toBe('rule.all[0].params.price');
        expect(field(planInput([leaf('flatten', { time: '24:00' })]))).toBe('rule.all[0].params.time');
        expect(field(planInput([{ ...leaf('dayVolume', { volume: 1 }), kind: 'toString' } as never]))).toBe('rule.all[0].kind');
        expect(field(planInput([leaf('dayVolume', { volume: 1 })], { guard: { min: 10, max: 5 } }))).toBe('action.guard');
        expect(field(planInput([leaf('dayVolume', { volume: 1 })], {}, { validity: { kind: 'date', date: '2026-02-30', session: 'day' } }))).toBe('validity.date');
    });

    it('其他路由', () => {
        expect(parseRequest('POST /cond/v1/pause-all', { reason: 'riskLocked' }).ok).toBe(true);
        expect(parseRequest('POST /cond/v1/pause-all', { reason: 'x' }).ok).toBe(false);
        expect(parseRequest('GET /cond/v1/plans', {}).ok).toBe(true);
        expect(parseRequest('GET /cond/v1/plans', { rev: 1.5 }).ok).toBe(false);
        expect(parseRequest('POST /cond/v1/plans/:id/resolve', { intentKey: 'p1#1#0', decision: { result: 'found', tradeId: 'abc' } }).ok).toBe(true);
        expect(parseRequest('POST /cond/v1/plans/:id/resolve', { intentKey: 'p1#1#0', decision: { result: 'notSent', tradeId: 'abc' } }).ok).toBe(false);
        expect(parseRequest('POST /cond/v1/drafts/:id/arm', { digest: 'd', acknowledged: ['hasOwnProperty'] }).ok).toBe(false);
        expect(parseRequest('POST /cond/v1/leases', { clientId: 'c1', label: 'PC', locked: false, entryBlocked: true, exits: null }).ok).toBe(true);
        expect(parseRequest('POST /cond/v1/leases', { clientId: 'c1', label: 'PC', locked: false, exits: null }).ok).toBe(false);
        expect(parseRequest('POST /cond/v1/drafts', { requestId: 'r', plans: [good()], group: 'none', replaces: null }).ok).toBe(true);
    });
});
