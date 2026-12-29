// src/cond/testing/fake-sidecar.ts — fork：假的永豐 sidecar（只綁 127.0.0.1 隨機埠），可注入各種故障。

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Account, StockPosition } from '../../lib/types/portfolio';
import type { Trade } from '../../lib/types/order';

export const TEST_ACCOUNT: Account = {
    account_type: 'S', person_id: 'A123456789', broker_id: '9A95', account_id: '1234567', signed: true, username: '王小明',
};
/** 出現在日誌、API 或狀態檔都算外流 */
export const SECRETS = [TEST_ACCOUNT.person_id, TEST_ACCOUNT.account_id, TEST_ACCOUNT.username];

/** 下單的反應；noReply 系列不回應，由呼叫端逾時 */
export type PlaceMode =
    | 'accept' | 'acceptWithEvents' | 'reserved'
    | 'noReplyButPlaced' | 'noReplyNotPlaced' | 'closeButPlaced'
    | 'failed200' | 'refused400' | 'unknown409' | 'notConnected503' | 'waitingRefresh500';

export interface PlacedOrder { id: string; tag: string; code: string; quantity: number; price: number; body: Record<string, unknown> }
interface StockInfo { reference: number; last: number; dayTrade: string; updateDate: string; bid: [number, number]; ask: [number, number]; suspended: boolean; unit: number; disposition: number | null; volume: number; tradedAt: { date: string; time: string } }

/** time：台北牆鐘 */
export interface FakeSidecarOptions { time: () => { date: string; time: string }; port?: number }

type Json = Record<string, unknown>;

const subscription = (body: Json): Json => ({
    security_type: body.security_type, exchange: body.exchange, code: body.code, target_code: body.target_code ?? null,
    quote_type: body.quote_type, intraday_odd: body.intraday_odd ?? false,
});

export class FakeSidecar {
    simulation = true;
    instanceId = 'inst-1';
    lastMaintenance = '2026-12-23T00:22:00Z';
    recovering = false;
    /** 訂閱清單的旗標 */
    partial = false;
    unavailable = false;
    /** 清單另外出現的項目，例如沒見過的格式 */
    extraItems: Json[] = [];
    pageSize = 200;
    /** 訂閱請求回成功，但實際上沒有訂到 */
    subscribeIgnored = false;
    webUp = true;
    /** 接受 SSE 連線但一直不回應標頭 */
    streamHangs = false;
    streamRequests = 0;
    place: PlaceMode = 'accept';
    cancel: 'accept' | 'noReplyButCancelled' | 'refused400' = 'accept';
    accounts: Account[] = [TEST_ACCOUNT];
    positions: StockPosition[] = [];
    readonly stocks = new Map<string, StockInfo>();
    readonly subscriptions = new Set<string>();
    readonly trades: Trade[] = [];
    /** sidecar 漏掉回報時的舊內容：refresh: false 只看得到這份，refresh: true 向券商取回後更新 */
    cachedTrades: Trade[] | null = null;
    /** 合約資料讀不到 */
    failInfo = false;
    failSnapshots = false;
    /** 收到的每一次下單，不論結果 */
    readonly placed: PlacedOrder[] = [];
    readonly cancels: string[] = [];
    readonly requests: { method: string; path: string; body: Json }[] = [];
    readonly subscribeLog: string[] = [];
    /** 在回應前同步執行，用來製造競態 */
    onRequest: (path: string, body: Json) => void = () => undefined;
    held = 0;
    /** 回應前再等一下（用測試時鐘製造回得慢的端點） */
    delay: (path: string, body: Json) => Promise<void> | undefined = () => undefined;
    /** 委託清單的內容是收到查詢當下的，不是回覆當下的 */
    listAtStart = false;

    private readonly holds = new Map<string, { promise: Promise<void>; release: () => void }>();
    private readonly streams = new Set<ServerResponse>();
    private readonly server = http.createServer((req, res) => { void this.handle(req, res).catch(() => { res.destroy(); }); });
    private sequence = 0;

    private constructor(private readonly options: FakeSidecarOptions) {}

    static async start(options: FakeSidecarOptions): Promise<FakeSidecar> {
        const sidecar = new FakeSidecar(options);
        sidecar.stock('2330', 1_000);
        await new Promise<void>(resolve => { sidecar.server.listen(options.port ?? 0, '127.0.0.1', resolve); });
        return sidecar;
    }

    get port(): number { return (this.server.address() as AddressInfo).port; }
    get url(): string { return `http://127.0.0.1:${this.port}`; }
    get streamCount(): number { return this.streams.size; }

    async close(): Promise<void> {
        for (const h of this.holds.values()) h.release();
        await new Promise<void>(resolve => {
            this.server.close(() => resolve());
            this.server.closeAllConnections();
        });
    }

    // ───────── 情境 ─────────

    /** 換價不推送：等於引擎沒有收到的一筆成交 */
    stock(code: string, last: number, over: Partial<StockInfo> = {}): void {
        const tradedAt = this.options.time();
        this.stocks.set(code, {
            reference: last, last, dayTrade: 'Yes', updateDate: tradedAt.date, volume: (this.stocks.get(code)?.volume ?? 1_000) + 1, tradedAt, bid: [last - 1, 50], ask: [last + 1, 60], suspended: false, unit: 1_000, disposition: null, ...over,
        });
    }

    hold(path: string): () => void {
        let release: () => void = () => undefined;
        const promise = new Promise<void>(resolve => { release = resolve; });
        this.holds.set(path, { promise, release: () => { this.holds.delete(path); release(); } });
        return () => this.holds.get(path)?.release();
    }

    /** 靜默丟掉訂閱：SSE 不斷線，也沒有任何通知 */
    dropSubscriptions(): void { this.subscriptions.clear(); }

    maintenance(at: string): void {
        this.lastMaintenance = at;
        this.subscriptions.clear();
    }

    /** 換程序：instance 改變、訂閱與本機委託快取消失、串流中斷；委託在券商端仍存在，回補時換新的 id */
    restart(instanceId: string): void {
        this.instanceId = instanceId;
        this.subscriptions.clear();
        for (const t of this.trades) t.order.id = `${instanceId}-${t.order.seqno}`;
        this.dropStreams();
    }

    dropStreams(): void {
        for (const s of [...this.streams]) s.destroy();
    }

    count(path: string): number { return this.requests.filter(r => r.path === path).length; }

    // ───────── 推送 ─────────

    push(event: string, data: unknown): void {
        for (const s of this.streams) s.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }

    heartbeat(): void { this.push('heartbeat', {}); }

    /** 只有訂閱存在才會送出，和真的一樣 */
    tick(code: string, close: number, at: { date: string; time: string }, over: Json = {}): boolean {
        if (!this.subscriptions.has(`${code}|Tick`)) return false;
        const s = this.stocks.get(code)!;
        if (!over.simtrade) Object.assign(s, { last: close, bid: [close - 1, 50], ask: [close + 1, 60], volume: s.volume + 3, tradedAt: at });
        this.push('tick_stk', {
            code, date: at.date, time: at.time, open: '1000', high: String(Math.max(1_000, close)), low: String(Math.min(1_000, close)), close: String(close),
            avg_price: '1000.5', volume: 3, total_volume: s.volume, tick_type: 1, simtrade: false, intraday_odd: false, ...over,
        });
        return true;
    }

    book(code: string, bids: [number, number][], asks: [number, number][], at: { date: string; time: string }, over: Json = {}): boolean {
        if (!this.subscriptions.has(`${code}|BidAsk`)) return false;
        const fill = (rows: [number, number][], i: 0 | 1) => Array.from({ length: 5 }, (_, n) => rows[n]?.[i] ?? 0);
        this.push('bidask_stk', {
            code, date: at.date, time: at.time, simtrade: false, intraday_odd: false,
            bid_price: fill(bids, 0).map(String), bid_volume: fill(bids, 1), ask_price: fill(asks, 0).map(String), ask_volume: fill(asks, 1), ...over,
        });
        return true;
    }

    orderEvent(trade: Trade, opType = 'New', opCode = '00', eventId = `o-${++this.sequence}`): void {
        this.push('order_event', { state: 'StockOrder', data: { StockOrder: {
            event_id: eventId,
            operation: { op_type: opType, op_code: opCode, op_msg: opCode === '00' ? '' : '委託被拒' },
            order: { ...trade.order, account: TEST_ACCOUNT },
            status: { order_quantity: trade.order.quantity, cancel_quantity: 0, modified_price: 0, exchange_ts: 0 },
            contract: { code: trade.contract.code, name: '' },
        } } });
    }

    dealEvent(trade: Trade, quantity: number, exchangeSeq: string, eventId = `d-${exchangeSeq}`): void {
        this.push('order_event', { state: 'StockDeal', data: { StockDeal: {
            event_id: eventId, trade_id: trade.order.id, seqno: trade.order.seqno, ordno: trade.order.ordno, exchange_seq: exchangeSeq,
            broker_id: TEST_ACCOUNT.broker_id, account_id: TEST_ACCOUNT.account_id, action: trade.order.action, code: trade.contract.code,
            order_lot: 'Common', price: trade.order.price, quantity, custom_field: trade.order.custom_field, ts: 0,
        } } });
    }

    fill(trade: Trade, quantity = trade.order.quantity): void {
        trade.status.deal_quantity += quantity;
        trade.status.status = trade.status.deal_quantity >= trade.order.quantity ? 'Filled' : 'PartFilled';
    }

    // ───────── HTTP ─────────

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://fake');
        const path = url.pathname;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const text = Buffer.concat(chunks).toString('utf8');
        const body = (text ? JSON.parse(text) : {}) as Json;
        this.requests.push({ method: req.method ?? '', path, body });
        this.onRequest(path, body);
        if (path === '/api/v1/stream/data') { this.stream(res); return; }
        const listed = this.listAtStart && path === '/api/v1/order/trades' ? structuredClone(this.trades) : null;
        const hold = this.holds.get(path);
        if (hold) {
            this.held += 1;
            await hold.promise;
            this.held -= 1;
        }
        await this.delay(path, body);
        const json = (value: unknown, status = 200) => {
            const out = JSON.stringify(value);
            res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
            res.end(out);
        };
        const info = /^\/api\/v1\/data\/contracts\/([^/]+)\/info$/.exec(path);
        if (info) {
            const code = decodeURIComponent(info[1]!);
            const s = this.stocks.get(code);
            if (this.failInfo) return json({ message: 'unavailable' }, 503);
            if (!s) return json({ message: 'not found' }, 404);
            return json({
                region: 'TW', exchange: 'TSE', code, security_type: 'STK', target_code: null, name: `股票${code}`, currency: 'TWD',
                reference: s.reference, limit_up: Math.round(s.reference * 1.1), limit_down: Math.round(s.reference * 0.9),
                unit: s.unit, day_trade: s.dayTrade, update_date: s.updateDate, trading_suspended: s.suspended,
                disposition_level: s.disposition === null ? 0 : 1, disposition_match_interval_min: s.disposition,
            });
        }
        switch (path) {
            case '/healthz': return json({}, this.webUp ? 200 : 503);
            case '/api/v1/info': return json({ name: 'shioaji', version: '1.8.1', simulation: this.simulation, instance_id: this.instanceId });
            case '/api/v1/health': return json(
                {
                    status: 'ok', last_maintenance: this.lastMaintenance, next_maintenance: '2026-12-24T00:22:00Z',
                    session_recovering: this.recovering, instance_id: this.instanceId,
                }, this.recovering ? 503 : 200);
            case '/api/v1/auth/accounts': return json(this.accounts);
            case '/api/v1/auth/subscribe_trade': return json({ success: true });
            case '/api/v1/monitor/subscriptions': return json(this.listSubscriptions(url.searchParams));
            case '/api/v1/stream/subscribe': {
                const key = `${String(body.code)}|${String(body.quote_type)}`;
                this.subscribeLog.push(key);
                if (!this.subscribeIgnored) this.subscriptions.add(key);
                return json({ success: true, message: 'Subscription successful', subscription: subscription(body) });
            }
            case '/api/v1/stream/unsubscribe':
                this.subscriptions.delete(`${String(body.code)}|${String(body.quote_type)}`);
                return json({ success: true, message: 'Unsubscription successful', subscription: subscription(body) });
            case '/api/v1/data/snapshots': return this.failSnapshots ? json({ message: 'unavailable' }, 503) : json((body.contracts as Json[]).flatMap(c => {
                const s = this.stocks.get(String(c.code));
                return s ? [{
                    code: c.code, exchange: 'TSE', datetime: `${s.tradedAt.date}T${s.tradedAt.time}`, close: s.last, high: s.last, low: s.last, average_price: s.last,
                    buy_price: s.bid[0], buy_volume: s.bid[1], sell_price: s.ask[0], sell_volume: s.ask[1], total_volume: s.volume,
                }] : [];
            }));
            case '/api/v1/portfolio/position_unit': return json(this.positions);
            case '/api/v1/order/trades':
                if (body.refresh === true) this.cachedTrades = null;
                return json(listed ?? this.cachedTrades ?? this.trades);
            case '/api/v1/order/place_order': return this.placeOrder(body, res, json);
            case '/api/v1/order/cancel_order': return this.cancelOrder(String(body.trade_id), json);
            default: return json({ message: 'not found' }, 404);
        }
    }

    private stream(res: ServerResponse): void {
        this.streamRequests += 1;
        if (this.streamHangs) return;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        this.streams.add(res);
        res.on('close', () => { this.streams.delete(res); });
    }

    private listSubscriptions(q: URLSearchParams): Json {
        const all: Json[] = [...this.subscriptions].map(key => {
            const [symbol, quoteType] = key.split('|');
            const type = quoteType!.toLowerCase();
            return { type, symbol, topic: `${type === 'tick' ? 'TIC' : 'QUO'}/v1/STK/*/TSE/${symbol}`, desired: true };
        });
        all.push(...this.extraItems);
        const offset = Number(q.get('offset') ?? 0);
        const missing = this.partial || this.unavailable;
        const by = (type: string) => all.filter(i => i.type === type).length;
        return {
            total: all.length + 1, market_data: all.length, trade_accounts: 1, matched: all.length, by_type: { bidask: by('bidask'), tick: by('tick') },
            items: missing ? [] : all.slice(offset, offset + Math.min(this.pageSize, Number(q.get('limit') ?? 50))), partial: this.partial, unavailable: this.unavailable,
        };
    }

    private placeOrder(body: Json, res: ServerResponse, json: (value: unknown, status?: number) => void): void {
        const contract = body.contract as Json;
        const order = body.stock_order as Json;
        const n = ++this.sequence;
        const id = `${this.instanceId}-${String(n).padStart(6, '0')}`;
        const record: PlacedOrder = {
            id, tag: String(order.custom_field ?? ''), code: String(contract.code), quantity: Number(order.quantity), price: Number(order.price), body,
        };
        this.placed.push(record);
        const trade = {
            contract: { security_type: 'STK', exchange: 'TSE', code: record.code, target_code: null },
            order: {
                id, seqno: String(n).padStart(6, '0'), ordno: `A${String(n).padStart(4, '0')}`, action: order.action, price: record.price, quantity: record.quantity,
                price_type: order.price_type, order_type: order.order_type, order_lot: order.order_lot, order_cond: order.order_cond,
                custom_field: record.tag, account: TEST_ACCOUNT,
            },
            status: {
                id, status: 'Submitted', status_code: '0', order_ts: 0, order_quantity: record.quantity, deal_quantity: 0, cancel_quantity: 0, modified_price: 0, msg: '', deals: [],
            },
        } as unknown as Trade;
        const reply = (over: Partial<Trade['status']>, ordno = trade.order.ordno) => json({ ...trade, order: { ...trade.order, ordno }, status: { ...trade.status, ...over } });
        switch (this.place) {
            case 'accept': this.trades.push(trade); return reply({});
            case 'acceptWithEvents':
                // 成交回報先於委託回報與下單回應，並且重複送
                this.trades.push(trade);
                this.fill(trade);
                this.dealEvent(trade, record.quantity, `x${n}`);
                this.dealEvent(trade, record.quantity, `x${n}`);
                this.orderEvent(trade);
                return reply({});
            case 'reserved': this.trades.push(trade); return reply({ status: 'PendingSubmit', status_code: '0', msg: '委託處理中,請於交易時間確認委託狀態!' }, '00000');
            case 'noReplyButPlaced': this.trades.push(trade); return;
            case 'noReplyNotPlaced': return;
            case 'closeButPlaced': this.trades.push(trade); res.destroy(); return;
            case 'failed200':
                // 被拒的委託仍會留在清單裡
                Object.assign(trade.status, { status: 'Failed', status_code: '88', msg: `帳號 ${TEST_ACCOUNT.account_id} 風控拒絕` });
                this.trades.push(trade);
                return reply({});
            case 'refused400': return json({ message: 'EntryReject: 價格不合法', details: { error_code: 'EntryReject' } }, 400);
            case 'unknown409': this.trades.push(trade); return json({ message: 'OrderOutcomeUnknown', details: { error_code: 'OrderOutcomeUnknown' } }, 409);
            case 'notConnected503': return json({ message: 'NotConnected', details: { error_code: 'NotConnected' } }, 503);
            case 'waitingRefresh500': return json({ message: 'Waiting for explicit trade reconciliation' }, 500);
        }
    }

    private cancelOrder(tradeId: string, json: (value: unknown, status?: number) => void): void {
        this.cancels.push(tradeId);
        const trade = this.trades.find(t => t.order.id === tradeId);
        if (!trade || this.cancel === 'refused400') return json({ message: 'BadRequest: 委託不存在' }, 400);
        trade.status.status = 'Cancelled';
        trade.status.cancel_quantity = trade.order.quantity - trade.status.deal_quantity;
        if (this.cancel === 'accept') json(trade);
    }
}
