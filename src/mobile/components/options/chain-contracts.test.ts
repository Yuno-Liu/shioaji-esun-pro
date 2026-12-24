// T 字報價的合約讀取：只讀需要的代碼與月份、每天一份、讀不到的說出來並只補讀缺的
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { janContracts, junContracts, ROOTS, weeklyContracts } from './chain-test-data';

const api = vi.hoisted(() => ({ roots: vi.fn(), options: vi.fn() }));
vi.mock('../../../lib/shioaji', () => ({ fetchOptionRoots: api.roots, fetchOptions: api.options }));

import { contractsDay, loadChainContracts, LOAD_TIMEOUT_MS, nearMonths, resetChainContracts, ROOTS_LABEL } from './chain-contracts';

const DAY = '2026-12-24';
const asked = () => api.options.mock.calls.map(([root, q]) => (q?.deliveryMonth ? `${root}:${q.deliveryMonth}` : root)).sort();
const answer = async (root: string, q: { deliveryMonth?: string } = {}) => {
    if (root === 'TXO') return [...janContracts(), ...junContracts()].filter(c => !q.deliveryMonth || c.delivery_month === q.deliveryMonth);
    if (root === 'TX5') return weeklyContracts('TX5', '2026-12-30');
    if (root === 'TXU') throw Object.assign(new Error('no info_hash'), { status: 500 });
    return [];
};
beforeEach(() => {
    resetChainContracts();
    api.roots.mockReset().mockResolvedValue(ROOTS);
    api.options.mockReset().mockImplementation(answer);
});
afterEach(() => vi.useRealTimers());

describe('loadChainContracts', () => {
    it('只讀台指選擇權的代碼；月選只讀這個月與下個月；還沒有合約的週選不算失敗', async () => {
        const got = await loadChainContracts(false, DAY);
        expect(asked()).toEqual(['TX1', 'TX5', 'TXO:202612', 'TXO:202701', 'TXU', 'TXY']);
        expect(got.failures).toEqual([]);
        expect(got.full).toBe(false);
        expect(new Set(got.rows.map(c => c.root))).toEqual(new Set(['TXO', 'TX5']));
    });
    it('同一天只讀一次；要更遠的月份時只多讀一次全部的月選；隔天重讀', async () => {
        await Promise.all([loadChainContracts(false, DAY), loadChainContracts(false, DAY)]);
        const first = api.options.mock.calls.length;
        await loadChainContracts(false, DAY);
        expect(api.options).toHaveBeenCalledTimes(first);
        const all = await loadChainContracts(true, DAY);
        expect(api.options).toHaveBeenCalledTimes(first + 1);
        expect(all.full).toBe(true);
        expect(all.rows.some(c => c.delivery_month === '202706')).toBe(true);
        expect((await loadChainContracts(false, DAY)).full).toBe(true);
        await loadChainContracts(false, '2026-12-25');
        expect(api.roots).toHaveBeenCalledTimes(2);
    });
    it('兩個近月都沒有合約時讀全部；伺服器沒有依月份篩選時不重複', async () => {
        api.options.mockImplementation(async (root: string, q: { deliveryMonth?: string } = {}) => (root === 'TXO' && !q.deliveryMonth ? junContracts() : []));
        expect((await loadChainContracts(false, DAY)).rows).toHaveLength(18);
        resetChainContracts();
        api.options.mockImplementation(async (root: string) => (root === 'TXO' ? janContracts() : []));
        expect((await loadChainContracts(false, DAY)).rows).toHaveLength(122);
    });
    it('一個週選或清單失敗：其他的照樣用、說出缺哪個，重試只補讀缺的', async () => {
        api.options.mockImplementation(async (root: string, q?: { deliveryMonth?: string }) => { if (root === 'TX5') throw new Error('502'); return answer(root, q); });
        expect((await loadChainContracts(false, DAY)).failures).toEqual(['TX5']);
        api.options.mockClear().mockImplementation(answer);
        expect((await loadChainContracts(false, DAY)).failures).toEqual([]);
        expect(asked()).toEqual(['TX5']);
        resetChainContracts();
        api.roots.mockResolvedValue([]);
        expect(await loadChainContracts(false, DAY)).toMatchObject({ failures: [ROOTS_LABEL], identified: ['TXO'] });
    });
    it('全部失敗才算失敗；沒有回應時逾時', async () => {
        api.roots.mockRejectedValue(new Error('x'));
        api.options.mockRejectedValue(new Error('x'));
        await expect(loadChainContracts(false, DAY)).rejects.toThrow();
        vi.useFakeTimers();
        resetChainContracts();
        api.roots.mockResolvedValue(ROOTS);
        api.options.mockImplementation((root: string, q?: { deliveryMonth?: string }) => (root === 'TX5' ? new Promise(() => undefined) : answer(root, q)));
        const p = loadChainContracts(false, DAY);
        await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS + 10);
        expect((await p).failures).toEqual(['TX5']);
    });
    it('08:30 以前沿用前一天的合約；十二月的下個月是隔年一月', () => {
        expect(contractsDay(Date.parse('2026-12-25T08:29:00+08:00'))).toBe('2026-12-24');
        expect(contractsDay(Date.parse('2026-12-25T08:31:00+08:00'))).toBe('2026-12-25');
        expect(nearMonths(DAY)).toEqual(['202612', '202701']);
    });
});
