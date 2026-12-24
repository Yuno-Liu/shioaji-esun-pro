// 一檔股票的股期與權證（lib/stock-derivs.ts）：月份不重複、權證的快取與欄位、有沒有入口、看過的權證。樣本是真實資料的節錄
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../lib/types/contract';
import { FUTURES_2330, WARRANTS_2330 } from './__fixtures__/stock-derivs';

const m = vi.hoisted(() => ({
    futures: vi.fn(), warrants: vi.fn(), underlyings: vi.fn(), quota: 'left' as 'left' | 'used' | 'unknown',
    contract: [] as ((e: Record<string, unknown>) => void)[], cache: new Map<string, unknown>(), prime: vi.fn(),
}));
vi.mock('../../lib/shioaji', () => ({ fetchFutures: m.futures, fetchWarrants: m.warrants, fetchWarrantUnderlyings: m.underlyings }));
vi.mock('../../lib/stream', () => ({ onContractEvent: (l: (e: Record<string, unknown>) => void) => { m.contract.push(l); return () => undefined; } }));
vi.mock('../../lib/quote-quota', () => ({
    noRows: (r: unknown[]) => r.length === 0,
    confirmEmpty: async (p: Promise<unknown[]>, empty: (v: unknown[]) => boolean) => {
        const v = await p;
        if (empty(v) && m.quota !== 'left') throw new Error(m.quota);
        return v;
    },
}));
vi.mock('../../lib/contracts-cache', () => ({ getCachedContract: (c: string) => m.cache.get(c), primeContract: (c: ContractInfo) => { m.prime(c); m.cache.set(c.code, c); } }));

import { loadFuturesLists, resetFuturesListsForTest } from './futures-lists';
import {
    groupStockFutures, keepWarrantList, loadHasDerivs, loadStockFutures, loadWarrants, peekHasDerivs, peekStockFutures, peekWarrants, primeKnownWarrant,
    resetStockDerivsForTest, SEEN_KEY, WARRANT_STOCKS, warrantContract, warrantMark,
} from './stock-derivs';

const NOW = Date.parse('2026-12-25T10:00:00+08:00');
const store = new Map<string, string>();

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
    m.quota = 'left';
    m.futures.mockReset().mockImplementation(async ({ underlyingCode }: { underlyingCode?: string }) => (!underlyingCode || underlyingCode === '2330' ? FUTURES_2330 : []));
    m.warrants.mockReset().mockImplementation(async (code: string) => (code === '9999' ? [] : WARRANTS_2330));
    m.underlyings.mockReset().mockResolvedValue([{ underlying_code: '2330', name: '台積電', warrant_count: 1361 }]);
    m.cache.clear();
    m.prime.mockReset();
    resetStockDerivsForTest();
    resetFuturesListsForTest();
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('股期', () => {
    it('真實的 14 筆＝一般與小型各 5 個月份：R1、R2 不重複列；大的在前、依月份', () => {
        const { groups, adjusted } = groupStockFutures(FUTURES_2330, NOW);
        expect(groups.map(g => [g.label, g.size])).toEqual([['一般股票期貨', '1 口＝2,000 股'], ['小型股票期貨', '1 口＝100 股']]);
        expect(groups.map(g => g.contracts.map(c => c.code))).toEqual([['CDFA7', 'CDFB7', 'CDFC7', 'CDFF7', 'CDFI7'], ['QFFA7', 'QFFB7', 'QFFC7', 'QFFF7', 'QFFI7']]);
        expect(adjusted).toBe(0);
    });

    it('缺少實際月份那一筆時用別名補上實際代碼；最後交易日 13:30 之後不列；調整型只算數量；ETF 期貨另外標示', () => {
        const [near, alias] = FUTURES_2330 as [ContractInfo, ContractInfo];
        expect(groupStockFutures([alias], NOW).groups[0]!.contracts.map(c => [c.code, c.target_code])).toEqual([['CDFA7', null]]);
        const last = Date.parse('2027-01-20T13:30:00+08:00');
        expect(groupStockFutures([near], last - 1).groups).toHaveLength(1);
        expect(groupStockFutures([near], last).groups).toHaveLength(0);
        const adjusted = [{ ...near, code: 'CD1A7', root: 'CD1' }, { ...near, code: 'CEXA7', root: 'CEX', multiplier: 2020 }];
        expect(groupStockFutures(adjusted, NOW)).toEqual({ groups: [], adjusted: 2 });
        const etf = [{ ...near, code: 'SRFA7', root: 'SRF', spec_kind: 'etf_fut', multiplier: 1000 }, { ...near, code: 'NYFA7', root: 'NYF', spec_kind: 'etf_fut', multiplier: 10000 }];
        expect(groupStockFutures(etf, NOW).groups.map(g => [g.label, g.size])).toEqual([['一般 ETF 期貨', '1 口＝10,000 單位'], ['小型 ETF 期貨', '1 口＝1,000 單位']]);
        // 指數期貨不是股期
        expect(groupStockFutures([{ ...near, underlying_kind: 'I', underlying_code: 'IX0001', spec_kind: 'index_fut' }], NOW).groups).toEqual([]);
    });

    it('自選頁今天讀過全部期貨時直接用，不再查；沒有讀過才查這一檔，而且只查一次', async () => {
        await Promise.all([loadStockFutures('2330'), loadStockFutures('2330')]);
        expect(m.futures.mock.calls).toEqual([[{ underlyingCode: '2330' }]]);
        resetStockDerivsForTest();
        await loadFuturesLists();
        m.futures.mockClear();
        expect(peekStockFutures('2330')).toHaveLength(14);
        expect(peekStockFutures('1101')).toEqual([]);
        await loadStockFutures('2330');
        expect(m.futures).not.toHaveBeenCalled();
    });

    it('失敗不記住；流量用完的空答案當作失敗，不當成沒有股期', async () => {
        m.futures.mockRejectedValueOnce(new Error('down'));
        await expect(loadStockFutures('2330')).rejects.toThrow('down');
        await expect(loadStockFutures('2330')).resolves.toHaveLength(14);
        m.quota = 'used';
        await expect(loadStockFutures('1101')).rejects.toThrow('used');
        expect(peekStockFutures('1101')).toBeUndefined();
    });
});

describe('權證', () => {
    it('一天讀一次，只留需要的欄位；最多記 4 檔股票，08:00 換日重讀，合約變更時清掉', async () => {
        const { rows } = await loadWarrants('2330');
        expect(rows).toHaveLength(WARRANTS_2330.length);
        expect(rows.find(w => w.code === '03726B')).toEqual({
            code: '03726B', name: '台積電富邦64熊01', exchange: 'TSE', put: true, strike: 2722.51, expiry: '2027-04-29', lastDay: '2027-04-27',
            ratio: 0.002, upper: 2592.79, lower: 0, reference: 1.45, limitUp: 1.86, limitDown: 1.04, updated: '2026-12-24',
        });
        await loadWarrants('2330');
        expect(m.warrants).toHaveBeenCalledTimes(1);
        for (let i = 0; i < WARRANT_STOCKS; i++) await loadWarrants(`110${i}`);
        expect(peekWarrants('2330')).toBeUndefined();
        expect(peekWarrants('1103')).toBeDefined();
        // 台北 08:00 換日（07:59 還是前一天的商品檔）
        vi.setSystemTime(Date.parse('2026-12-26T07:59:00+08:00'));
        expect(peekWarrants('1103')).toBeDefined();
        vi.setSystemTime(Date.parse('2026-12-26T08:00:00+08:00'));
        expect(peekWarrants('1103')).toBeUndefined();
        await loadWarrants('1103');
        m.contract.forEach(l => l({ base_changed: true, security_type: 'FUT' }));
        expect(peekWarrants('1103')).toBeDefined();
        m.contract.forEach(l => l({ base_changed: true, security_type: 'WRT' }));
        expect(peekWarrants('1103')).toBeUndefined();
    });

    it('重新連線的通知：已經是今天的清單不重讀，前一天的要重讀；真正的變更一律重讀', async () => {
        const reconnect = () => m.contract.forEach(l => l({ action: 'RECONNECT', base_changed: true, security_type: null }));
        await loadWarrants('2330');
        reconnect();
        expect(peekWarrants('2330')).toBeUndefined();
        m.warrants.mockResolvedValue(WARRANTS_2330.map(w => ({ ...w, update_date: '2026-12-25' })));
        await loadWarrants('2330');
        reconnect();
        expect(peekWarrants('2330')).toBeDefined();
        m.contract.forEach(l => l({ action: 'MAINTENANCE', base_changed: true, security_type: null }));
        expect(peekWarrants('2330')).toBeUndefined();
    });

    it('週末重新連線：星期五的清單就是最新的，不重讀；星期一早上換檔後要重讀', async () => {
        const reconnect = () => m.contract.forEach(l => l({ action: 'RECONNECT', base_changed: true, security_type: null }));
        m.warrants.mockResolvedValue(WARRANTS_2330.map(w => ({ ...w, update_date: '2026-12-25' })));
        for (const [at, kept] of [['2026-12-26T10:00:00+08:00', true], ['2026-12-27T21:00:00+08:00', true], ['2026-12-28T08:30:00+08:00', false]] as const) {
            vi.setSystemTime(Date.parse(at));
            await loadWarrants('2330');
            reconnect();
            expect(peekWarrants('2330') !== undefined, at).toBe(kept);
        }
    });

    it('格式全部看不懂時是失敗，不說成沒有權證', async () => {
        m.warrants.mockResolvedValueOnce([{ code: '030156' }]);
        await expect(loadWarrants('2330')).rejects.toThrow('格式');
    });

    it('牛熊證與有上下限的要標出來', () => {
        const base = { code: '030156', name: '台積電永豐64購15', upper: 0, lower: 0 };
        expect(warrantMark(base)).toBeNull();
        expect(warrantMark({ code: '03726B', name: '台積電富邦64熊01', upper: 2592.79, lower: 0 })).toEqual({ label: '熊', price: '限制價 2,592.79' });
        expect(warrantMark({ code: '03001C', name: '某某元大64牛02', upper: 0, lower: 1800 })).toEqual({ label: '牛', price: '限制價 1,800' });
        // 名稱看不出來時看代碼最後一碼
        expect(warrantMark({ code: '03001X', name: '某某', upper: 0, lower: 0 })).toEqual({ label: '牛', price: '' });
        expect(warrantMark({ ...base, upper: 2500 })).toEqual({ label: '上限', price: '上限 2,500' });
        expect(warrantMark({ ...base, upper: 2500, lower: 1500 })).toEqual({ label: '上下限', price: '上限 2,500、下限 1,500' });
        // 股票名稱裡有「牛」不算
        expect(warrantMark({ ...base, name: '金牛元大64購15' })).toBeNull();
    });
});

describe('有沒有入口', () => {
    it('有權證就不用再查股期；兩種都沒有才是 false，記一天', async () => {
        expect(peekHasDerivs('2330')).toBeUndefined();
        await expect(loadHasDerivs('2330')).resolves.toBe(true);
        expect(m.futures).not.toHaveBeenCalled();
        await expect(loadHasDerivs('9999')).resolves.toBe(false);
        expect(peekHasDerivs('9999')).toBe(false);
        await loadHasDerivs('9999');
        expect(m.underlyings).toHaveBeenCalledTimes(1);
        expect(m.futures).toHaveBeenCalledTimes(1);
        expect(m.warrants).not.toHaveBeenCalled();
    });

    it('查不到時當作有（面板會說明），不記住', async () => {
        m.underlyings.mockRejectedValueOnce(new Error('down'));
        await expect(loadHasDerivs('9999')).resolves.toBe(true);
        await expect(loadHasDerivs('9999')).resolves.toBe(false);
    });
});

describe('交易頁的權證資料', () => {
    const bare = { security_type: 'WRT', code: '030157', name: '030157', reference: 0 };

    it('從清單讀過的權證：放入名稱、履約價與標的；不是今天的參考價與漲跌停清掉', async () => {
        await loadWarrants('2330');
        m.cache.set('030157', bare);
        primeKnownWarrant('030157');
        expect(m.prime).toHaveBeenCalledTimes(1);
        expect(m.cache.get('030157')).toMatchObject({ name: '台積電永豐64購16', underlying_code: '2330', strike_price: 3752.57, security_type: 'WRT', reference: 0, limit_up: 0 });
        // 已經有完整資料：不蓋掉
        primeKnownWarrant('030157');
        expect(m.prime).toHaveBeenCalledTimes(1);
    });

    it('重新連線清掉清單、或清單被擠掉之後：畫面上還沒開過的那一檔仍有名稱與標的', async () => {
        await loadWarrants('2330');
        m.contract.forEach(l => l({ action: 'RECONNECT', base_changed: true, security_type: null }));
        expect(peekWarrants('2330')).toBeUndefined();
        m.cache.set('030157', bare);
        primeKnownWarrant('030157');
        expect(m.cache.get('030157')).toMatchObject({ name: '台積電永豐64購16', underlying_code: '2330' });
        // 從清單點過一檔，之後看了別的股票：上一檔／下一檔走到沒開過的
        keepWarrantList((await loadWarrants('2330')));
        m.warrants.mockResolvedValue([WARRANTS_2330[0]!]);
        for (let i = 0; i < WARRANT_STOCKS; i++) await loadWarrants(`110${i}`);
        primeKnownWarrant('054460');
        expect(m.cache.get('054460')).toMatchObject({ underlying_code: '2330', strike_price: 1874.06 });
    });

    it('今天的參考價與漲跌停保留', async () => {
        m.warrants.mockResolvedValueOnce(WARRANTS_2330.map(w => ({ ...w, update_date: '2026-12-25' })));
        await loadWarrants('2330');
        primeKnownWarrant('030157');
        expect(m.cache.get('030157')).toMatchObject({ reference: 0.12, limit_up: 6.25 });
    });

    it('快取裡的參考價與漲跌停是 0 或前一天的：清單有今天的就換上，沒有就不動；今天的不蓋掉', async () => {
        const held = { ...bare, name: '台積電永豐64購16', underlying_code: '2330', update_date: '2026-12-24', limit_up: 0, limit_down: 0 };
        // 只有前一天的清單
        await loadWarrants('2330');
        m.cache.set('030157', held);
        primeKnownWarrant('030157');
        expect(m.prime).not.toHaveBeenCalled();
        resetStockDerivsForTest();
        m.warrants.mockResolvedValueOnce(WARRANTS_2330.map(w => ({ ...w, update_date: '2026-12-25' })));
        await loadWarrants('2330');
        for (const old of [held, { ...held, reference: 0.2, limit_up: 7, limit_down: 0.01 }]) {
            m.cache.set('030157', old);
            primeKnownWarrant('030157');
            expect(m.cache.get('030157')).toMatchObject({ reference: 0.12, limit_up: 6.25, update_date: '2026-12-25' });
        }
        m.prime.mockClear();
        m.cache.set('030157', { ...held, update_date: '2026-12-25', reference: 0.13, limit_up: 6.3 });
        primeKnownWarrant('030157');
        expect(m.prime).not.toHaveBeenCalled();
    });

    it('重新整理後從本機紀錄取回；壞掉的紀錄略過；股票代碼不處理', async () => {
        await loadWarrants('2330');
        primeKnownWarrant('030157');
        resetStockDerivsForTest();
        m.cache.clear();
        primeKnownWarrant('030157');
        expect(m.cache.get('030157')).toMatchObject({ name: '台積電永豐64購16', underlying_code: '2330' });
        m.cache.clear();
        store.set(SEEN_KEY, '[{"code":"030157"},null,3]');
        primeKnownWarrant('030157');
        store.set(SEEN_KEY, '{');
        primeKnownWarrant('030157');
        primeKnownWarrant('2330');
        expect(m.cache.size).toBe(0);
    });

    it('合約的欄位完整', async () => {
        const { rows } = await loadWarrants('2330');
        expect(warrantContract(rows.find(w => w.code === '03726B')!, '2330')).toMatchObject({ region: 'TW', security_type: 'WRT', exchange: 'TSE', target_code: null, call_put: 'P', expiry_date: '2027-04-29', last_trading_date: '2027-04-27' });
    });
});
