// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { condAccountKey } from '../client/account-key';
import type { Trade } from '../../lib/types/order';
import { TEST_ACCOUNT } from '../testing/fake-sidecar';
import { stockTradingDay, taipeiTimestamp } from './clock';
import { limitEnvName, readConfig } from './config';
import { createLogger } from './logger';
import { mapMarketEvent } from './market-map';
import { mapOrderEvent, mapPositions, mapTrades, placeOutcome } from './order-map';
import { SseParser, type SseMessage } from './sse';

const reply = (status: number, body: unknown) => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body), contentType: 'application/json' });
const trade = (order: object = {}, status: object = {}) => ({
    contract: { code: '2330' },
    order: { id: 'T1', seqno: '1', ordno: 'A0001', action: 'Sell', price: 900, quantity: 3, order_lot: 'Common', custom_field: 'cabc12', ...order },
    status: { status: 'Submitted', status_code: '0', msg: '', deal_quantity: 0, cancel_quantity: 0, modified_price: 0, order_ts: 0, ...status },
}) as unknown as Trade;

it('SSE：任意切段、CRLF、多行 data、註解與中文都正確', () => {
    const text = ': hi\n\nevent: a\r\ndata: 台積\r\ndata: 電\r\n\r\ndata: {"x":1}\n\nevent: 未完';
    const bytes = Buffer.from(text, 'utf8');
    for (const size of [1, 2, 3, 7, 1_000]) {
        const out: SseMessage[] = [];
        const parser = new SseParser(m => out.push(m));
        for (let i = 0; i < bytes.length; i += size) parser.push(bytes.subarray(i, i + size));
        expect(out).toEqual([{ event: 'a', data: '台積\n電' }, { event: 'message', data: '{"x":1}' }]);
    }
});

describe('行情', () => {
    const tick = { code: '2330', date: '2026-12-23', time: '10:00:01.234567', close: '995.0', high: '1000', low: '990', volume: 3, total_volume: 1_234, avg_price: '996.1', tick_type: 1, simtrade: false };
    const book = { code: '2330', date: '2026-12-23', time: '09:00:00', bid_price: ['0', '995', '0', '0', '0'], bid_volume: [120, 5, 0, 0, 0], ask_price: ['996', '997', '0', '0', '0'], ask_volume: [0, 8, 0, 0, 0] };

    it('成交：價格是字串，轉成數字，時間為台北', () => {
        expect(mapMarketEvent('tick_stk', JSON.stringify(tick))).toEqual({ channel: 'Tick', suspended: false, event: {
            type: 'trade', code: '2330', at: Date.UTC(2026, 11, 23, 2, 0, 1, 234), close: 995, high: 1_000, low: 990, volume: 3, totalVolume: 1_234, avgPrice: 996.1, tickSide: 'outer', simulated: false,
        } });
    });

    it('五檔：缺價位時去掉空檔，市價委託（價 0 有量）與量 0 的檔位保留', () => {
        expect(mapMarketEvent('bidask_stk', JSON.stringify(book))?.event).toMatchObject({
            bids: [{ price: 0, volume: 120 }, { price: 995, volume: 5 }], asks: [{ price: 996, volume: 0 }, { price: 997, volume: 8 }],
        });
        const empty = { ...book, bid_price: ['0', '0'], bid_volume: [0, 0] };
        expect(mapMarketEvent('bidask_stk', JSON.stringify(empty))?.event).toMatchObject({ bids: [] });
    });

    it.each([
        ['不是 JSON', 'tick_stk', '{'], ['價格為空', 'tick_stk', { ...tick, close: '' }], ['價格 0', 'tick_stk', { ...tick, close: '0' }], ['沒有時間', 'tick_stk', { ...tick, time: undefined }],
        ['零股', 'tick_stk', { ...tick, intraday_odd: true }], ['長度不一致', 'bidask_stk', { ...book, bid_volume: [1] }], ['不認得的事件', 'other', tick],
    ])('%s：忽略', (_n, name, data) => {
        expect(mapMarketEvent(name, typeof data === 'string' ? data : JSON.stringify(data))).toBeNull();
    });

    it('指數欄位是 PascalCase', () => {
        expect(mapMarketEvent('quote_idx', JSON.stringify({ Code: '001', Close: '23000.5', Date: '2026-12-23', Time: '10:00:00' }))?.event)
            .toMatchObject({ type: 'index', code: '001', close: 23_000.5 });
    });
});

describe('下單回應', () => {
    it.each<[string, ReturnType<typeof reply>, object]>([
        ['接受', reply(200, trade()), { status: 'accepted', reserved: false, ref: { tradeId: 'T1', instanceId: 'i1' } }],
        ['預約單', reply(200, trade({ ordno: '00000' }, { status: 'PendingSubmit', msg: '委託處理中,請於交易時間確認委託狀態!' })), { status: 'accepted', reserved: true }],
        ['200 但失敗', reply(200, trade({}, { status: 'Failed', status_code: '88' })), { status: 'refused' }],
        ['有代碼的拒絕', reply(400, { message: 'EntryReject', details: { error_code: 'EntryReject' } }), { status: 'refused', code: 'EntryReject' }],
        ['結果不明', reply(409, { message: 'OrderOutcomeUnknown', details: { error_code: 'OrderOutcomeUnknown' } }), { status: 'unknown' }],
        ['沒有連上', reply(503, { message: 'NotConnected', details: { error_code: 'NotConnected' } }), { status: 'notSent' }],
        ['要先重新整理', reply(500, { message: 'Waiting for explicit trade reconciliation' }), { status: 'notSent' }],
        ['沒有內容的 500', reply(500, ''), { status: 'unknown' }],
        ['閘道錯誤頁', reply(502, '<html>'), { status: 'unknown' }],
        ['200 但看不懂', reply(200, 'oops'), { status: 'unknown', code: 'UNREADABLE' }],
        ['200 但沒有委託編號', reply(200, trade({ id: '' })), { status: 'unknown' }],
    ])('%s', (_n, r, expected) => {
        expect(placeOutcome(r, 'i1', Date.UTC(2026, 11, 23, 2))).toMatchObject(expected);
    });
});

describe('委託與庫存', () => {
    const now = Date.UTC(2026, 11, 23, 2);
    const key = condAccountKey(TEST_ACCOUNT);

    it('清單中被拒的列另外產生被拒回報', () => {
        const { rows, refused } = mapTrades([trade(), trade({ id: 'T2', custom_field: 'cxyz99' }, { status: 'Failed', status_code: '88' })], key, 'i1', now);
        expect(rows.map(r => [r.ref.tradeId, r.terminal])).toEqual([['T1', false], ['T2', true]]);
        expect(refused).toMatchObject([{ kind: 'refused', tag: 'cxyz99', ref: { tradeId: 'T2' } }]);
    });

    it('成交回報沒有成交序號時不採用，避免重複計算', () => {
        const deal = { event_id: 'e', trade_id: 'T1', seqno: '1', ordno: 'A0001', exchange_seq: 'x1', broker_id: '9A95', account_id: '1234567', action: 'Sell', code: '2330', order_lot: 'Common', price: 900, quantity: 2, custom_field: 'cabc12', ts: 0 };
        const raw = (over: object) => JSON.stringify({ state: 'StockDeal', data: { StockDeal: { ...deal, ...over } } });
        expect(mapOrderEvent(raw({}), 'i1', now)).toMatchObject({ kind: 'deal', accountKey: key, tag: 'cabc12', fill: { exchangeSeq: 'x1', quantity: 2 } });
        expect(mapOrderEvent(raw({ exchange_seq: '' }), 'i1', now)).toBeNull();
        expect(mapOrderEvent('{', 'i1', now)).toBeNull();
    });

    it('庫存清單裡沒有的監看部位補上 0 股', () => {
        const position = { env: 'simulation' as const, accountKey: key, code: '2317', cond: 'Cash' as const, exitSide: 'Sell' as const };
        const rows = mapPositions([{ id: 1, code: '2330', direction: 'Buy', quantity: 1_500, price: 950, last_price: 1, pnl: 0, yd_quantity: 0, cond: 'Cash' }], key, 'simulation', [position], 1, 2).snapshots;
        expect(rows.map(r => [r.position.code, r.position.exitSide, r.quantity])).toEqual([['2330', 'Sell', 1_500], ['2317', 'Sell', 0]]);
    });
});

describe('設定、時間與日誌', () => {
    it('預設不送單；不認得的值拒絕啟動', () => {
        expect(readConfig({})).toMatchObject({ send: 'off', token: null, host: '127.0.0.1', port: 8091, stateDir: '/app/state', exposure: { bind: 'loopback', basicAuth: false } });
        for (const env of [{ COND_ENGINE_SEND: 'production' }, { COND_ENGINE_SEND: 'on' }, { PORT: 'x' }, { COND_LIMIT_LOTS_PER_ORDER: 'abc' }, { COND_LIMIT_LOTS_PER_ORDER: '-1' }]) {
            expect(() => readConfig(env)).toThrow();
        }
    });

    it('上限的環境變數名稱', () => {
        expect(Object.keys(readConfig({}).limits).map(limitEnvName)).toMatchInlineSnapshot(`
          [
            "COND_LIMIT_LOTS_PER_ORDER",
            "COND_LIMIT_ODD_SHARES_PER_ORDER",
            "COND_LIMIT_CONTRACTS_PER_ORDER",
            "COND_LIMIT_AMOUNT_PER_ORDER",
            "COND_LIMIT_ENTRIES_PER_DAY",
            "COND_LIMIT_ENTRY_AMOUNT_PER_DAY",
            "COND_LIMIT_EXITS_PER_DAY",
            "COND_LIMIT_SENDS_PER_SYMBOL_PER_MINUTE",
            "COND_LIMIT_ACTIVE_PLANS",
            "COND_LIMIT_WATCHED_SYMBOLS",
            "COND_LIMIT_VALIDITY_DAYS",
            "COND_LIMIT_ENTRY_GUARD_PCT",
          ]
        `);
        expect(readConfig({ COND_LIMIT_ENTRIES_PER_DAY: '3' }).limits.entriesPerDay).toBe(3);
    });

    it.each([['0.0.0.0', 'off', 'network', false], ['127.0.0.1', '', 'loopback', false], ['0.0.0.0', 'Private', 'network', true]])('WEB_BIND=%s WEB_BASIC_AUTH=%s', (bind, auth, expected, basicAuth) => {
        expect(readConfig({ WEB_BIND: bind, WEB_BASIC_AUTH: auth }).exposure).toEqual({ bind: expected, basicAuth });
    });

    it('時間與時區無關', () => {
        expect(taipeiTimestamp('2026-12-23', '09:00:00')).toBe(Date.UTC(2026, 11, 23, 1));
        expect(stockTradingDay(Date.UTC(2026, 11, 26, 4))).toBe('2026-12-25');
    });

    it('日誌：帳號、姓名、券商訊息與物件都不寫出', () => {
        const lines: string[] = [];
        const log = createLogger(l => lines.push(l), () => 0);
        log.warn('x', { a: '1234567890', b: '王小明 風控拒絕', c: 'inst-1' });
        expect(lines[0]).not.toMatch(/1234567890|王小明|風控/);
        expect(lines[0]).toContain('inst-1');
    });
});
