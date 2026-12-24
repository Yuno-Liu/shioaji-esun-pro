// 盤中異動的範圍：哪些股票算自己的、讀取狀況、另存的訊號不被全市場擠掉、只留最新一個交易日
import { describe, expect, it } from 'vitest';
import type { ServerWatchlist } from '../../../lib/shioaji';
import type { ScannerSignalEvent } from '../../../lib/types/market';
import type { AccountedPosition } from '../../../lib/types/portfolio';
import { heldStatus, heldStockCodes, latestDaySignals, mergeSignals, OwnSignals, OWN_SIGNAL_LIMIT, watchStatus, watchStockCodes } from './own-signals';

let n = 0;
const signal = (code: string, date = '2026-12-24'): ScannerSignalEvent => {
    n += 1;
    return { scanner: 'trade_price_surge', exchange: 'TSE', quote: { code, date, time: `10:00:00.${n}` }, extra: {}, received_at: n } as unknown as ScannerSignalEvent;
};
const codes = (rows: readonly ScannerSignalEvent[]) => rows.map(r => r.quote.code);
/** 同 lib：最新在前、原地變動、只留 250 筆 */
function push(pool: ScannerSignalEvent[], ...rows: ScannerSignalEvent[]) {
    for (const r of rows) pool.unshift(r);
    if (pool.length > 250) pool.length = 250;
}
const query = (over: object = {}) => ({ updatedAt: 1, error: null, reasons: [], failure: null, ...over });

describe('哪些股票', () => {
    it('自選：全部清單的台股股票；美股、期貨、指數、權證不算', () => {
        const list = (id: string, contracts: object[]) => ({ id, name: id, contracts }) as ServerWatchlist;
        expect(watchStockCodes([
            list('a', [{ code: '2330', security_type: 'STK', exchange: 'TSE' }, { code: 'TXFR1', security_type: 'FUT', exchange: 'TAIFEX' }, { code: 'IX0001', security_type: 'IND', exchange: 'TSE' }]),
            list('b', [{ code: '6488', security_type: 'STK', exchange: 'OTC' }, { code: '2330', security_type: 'STK', exchange: 'TSE' }, { code: 'AAPL', security_type: 'STK', exchange: 'NASDAQ', region: 'US' }, { code: '030001', security_type: 'WRT', exchange: 'TSE' }, { code: '1101', security_type: null, exchange: 'TSE' }]),
        ])).toBe('1101,2330,6488');
    });

    it('持倉：台股帳戶、數量大於 0；市價改變時內容相同', () => {
        const pos = (code: string, quantity: number, type = 'S', last = 1) => ({ code, quantity, last_price: last, account: { account_type: type } }) as unknown as AccountedPosition;
        const rows = [pos('2603', 1000), pos('2330', 5), pos('2317', 0), pos('TXFA7', 1, 'F'), pos('AAPL', 1, 'H'), pos('2330', 1000)];
        expect(heldStockCodes(rows)).toBe('2330,2603');
        expect(heldStockCodes(rows.map(r => ({ ...r, last_price: 99 })))).toBe('2330,2603');
        expect(heldStockCodes([])).toBe('');
    });

    it('讀取狀況：沒讀到、失敗、可能過期分開；成本估算不算', () => {
        expect(heldStatus(query({ updatedAt: null }))).toBe('loading');
        expect(heldStatus(query({ updatedAt: null, error: 'x', reasons: ['query-failed'] }))).toBe('failed');
        expect(heldStatus(query({ error: 'x', reasons: ['query-failed'] }))).toBe('old');
        expect(heldStatus(query({ error: 'x', reasons: ['cost-estimate'] }))).toBe('ok');
        const wl = (over: object) => ({ serverLists: [], loading: false, loadError: false, ...over });
        expect([null, wl({ loading: true }), wl({ loadError: true }), wl({}), wl({ serverLists: [{}], loadError: true }), wl({ serverLists: [{}], loading: true })].map(v => watchStatus(v as Parameters<typeof watchStatus>[0])))
            .toEqual(['failed', 'loading', 'failed', 'ok', 'old', 'ok']);
    });
});

describe('另存的訊號', () => {
    it('全市場湧入上千筆：自己的仍留著，而且不重複、新的在前', () => {
        const pool: ScannerSignalEvent[] = [];
        const own = new OwnSignals();
        own.setCodes(new Set(['2330', '2317']), pool);
        push(pool, signal('2330'));
        own.collect(pool);
        for (let i = 0; i < 1200; i++) {
            push(pool, signal(String(5000 + i)));
            own.collect(pool);
        }
        push(pool, signal('2317'), signal('9999'));
        own.collect(pool);
        own.collect(pool);
        expect(codes(pool)).not.toContain('2330');
        expect(codes(own.list())).toEqual(['2317', '2330']);
    });

    it('有上限；換代碼時拿掉不在裡面的，新加的從還留著的訊號補', () => {
        const pool: ScannerSignalEvent[] = [];
        const own = new OwnSignals();
        own.setCodes(new Set(['2330']), pool);
        for (let i = 0; i < OWN_SIGNAL_LIMIT + 60; i++) {
            push(pool, signal('2330'), signal('2317'));
            own.collect(pool);
        }
        expect(own.list()).toHaveLength(OWN_SIGNAL_LIMIT);
        own.setCodes(new Set(['2330', '2317']), pool);
        const got = own.list().map(s => s.received_at);
        expect(got).toEqual([...got].sort((a, b) => b - a));
        expect(new Set(got).size).toBe(OWN_SIGNAL_LIMIT);
        expect(codes(own.list())).toContain('2317');
        own.setCodes(new Set(['2317']), pool);
        expect(new Set(codes(own.list()))).toEqual(new Set(['2317']));
    });

    it('只留最新一個交易日；合併時同一筆只列一次、依時間排', () => {
        const old = signal('2330', '2026-12-23');
        const a = signal('2330');
        const b = signal('2603');
        expect(latestDaySignals([a, old])).toEqual([a]);
        expect(latestDaySignals([])).toEqual([]);
        expect(mergeSignals([a, old], [b, a])).toEqual([b, a]);
        const pool = [old];
        const own = new OwnSignals();
        own.setCodes(new Set(['2330']), pool);
        expect(own.list()).toEqual([old]);
        push(pool, a);
        own.collect(pool);
        expect(own.list()).toEqual([a]);
    });
});
