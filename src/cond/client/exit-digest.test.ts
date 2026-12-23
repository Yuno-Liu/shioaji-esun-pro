// 停損停利摘要：涵蓋範圍、排除項目、去重、沒有變動時回同一個陣列；不含帳號
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BracketPlan } from '../../lib/bracket-core';
import type { TriggerOrder } from '../../lib/trigger-engine';

const m = vi.hoisted(() => ({ triggers: [] as unknown[], brackets: [] as unknown[], base: '' }));
vi.mock('../../lib/trigger-engine', () => ({ getTriggers: () => m.triggers }));
vi.mock('../../lib/bracket', () => ({ getBrackets: () => m.brackets }));
vi.mock('../../lib/bracket-core', () => ({ isLive: (p: { live: boolean }) => p.live }));
vi.mock('../../lib/protection-env', () => ({ envBase: (e: string) => e.slice(0, e.lastIndexOf('|')) }));
vi.mock('../../lib/runtime', () => ({ getApiBase: () => m.base }));

import { currentExitDigest } from './exit-digest';

const account = { account_type: 'S', broker_id: '9A95', account_id: '0012345' } as const;
const t = (over: Partial<TriggerOrder>): TriggerOrder => ({
    id: 'x', code: '2330', orderCode: '2330', env: '|simulation', account, condition: 'below', price: 900, action: 'Sell', quantity: 2, kind: 'stop', ...over,
});
const b = (over: Record<string, unknown>) => ({
    id: 'b', env: '|simulation', account, market: 'stock', orderCode: '2317', action: 'Buy', live: true, ...over,
}) as unknown as BracketPlan;

beforeEach(() => { m.triggers = []; m.brackets = []; });

describe('currentExitDigest', () => {
    it('觸價單、括號單（含還沒成交的）、收盤前平倉、待確認都列入；沒有完整帳號', () => {
        m.triggers = [
            t({ id: 'a' }),
            t({ id: 'p', code: '2454', orderCode: '2454', pending: { price: 1, at: 1 } }),
            t({ id: 'f', time: { kind: 'flatten', at: 1, scope: 'account' } }),
            t({ id: 'l', code: '2317', orderCode: '2317', bracketId: 'b' }),
        ];
        m.brackets = [b({}), b({ id: 'c', orderCode: '2603' })];
        const digest = currentExitDigest();
        expect(digest.map(e => [e.id, e.source, e.code])).toEqual([
            ['a', 'trigger', '2330'], ['p', 'pending', '2454'], ['f', 'flatten', null], ['l', 'bracket', '2317'], ['c', 'bracket', '2603'],
        ]);
        expect(JSON.stringify(digest)).not.toContain('12345');
    });

    it('不列入：警示、已暫停、舊資料、其他伺服器位址、已結束的括號單', () => {
        m.triggers = [t({ kind: 'alert' }), t({ paused: true }), t({ suspended: '舊版', env: undefined }), t({ env: 'http://other|simulation' })];
        m.brackets = [b({ live: false }), b({ dismissed: true }), b({ env: 'http://other|simulation' })];
        expect(currentExitDigest()).toEqual([]);
    });

    it('同一部位只留一筆；快照沒變回同一個陣列，變了才重算', () => {
        m.triggers = [t({ id: 'a' }), t({ id: 'b', kind: 'take', price: 1000 })];
        const first = currentExitDigest();
        expect(first).toHaveLength(1);
        expect(currentExitDigest()).toBe(first);
        m.triggers = [];
        expect(currentExitDigest()).toEqual([]);
    });
});
