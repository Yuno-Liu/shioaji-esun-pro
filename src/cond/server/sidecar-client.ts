// src/cond/server/sidecar-client.ts — fork：永豐 sidecar 的端點與逾時。
//
// 只有這個檔案知道下單與刪單的路徑；影子模式（COND_ENGINE_SEND=off）在這裡就擋下，不建立連線。

import type { Trade } from '../../lib/types/order';
import type { Account, StockPosition } from '../../lib/types/portfolio';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import type { ContractRef, SendMode, Tri } from '../core/model';
import type { Clock } from './clock';
import type { HttpClient, HttpReply } from './http-request';
import { openSse, type SseHandlers } from './sse';

export type Channel = 'Tick' | 'BidAsk' | 'Quote';

export interface SidecarInfo { simulation: boolean | null; instanceId: string | null }
export interface SidecarHealth { lastMaintenance: string | null; recovering: boolean }

export class SidecarHttpError extends Error {
    constructor(readonly status: number) { super(`HTTP ${status}`); }
}

export const ORDER_TIMEOUT_MS = 10_000;
export const ORDERS_READ_TIMEOUT_MS = 1_000;
const READ_TIMEOUT_MS = 3_000;
/** 模擬環境開盤後常超過 2 秒才回，有時超過 10 秒。觸發流程不會等這麼久（engine 的 portfolioFor），晚到的照樣採用 */
export const POSITIONS_READ_TIMEOUT_MS = 15_000;
/** 券商端對帳，可能很久 */
const REFRESH_TIMEOUT_MS = 30_000;
const SUBSCRIPTION_PAGE = 200;
const MAX_PAGES = 10;

export const contractBody = (c: ContractRef) => ({
    security_type: c.securityType,
    region: 'TW',
    exchange: c.exchange,
    code: c.code,
    // 空字串會讓 sidecar 回 500
    target_code: c.targetCode || null,
});

export const accountSelector = (a: Account) => ({ account_type: a.account_type, broker_id: a.broker_id, account_id: a.account_id });

/** 訂閱清單的一項（sidecar 1.8.1）；topic 決定是哪個市場的哪一種行情 */
interface SubscriptionItem { type?: unknown; symbol?: unknown; topic?: unknown; desired?: unknown }
const TOPIC_KINDS: Readonly<Record<string, string>> = { tick: 'TIC', bidask: 'QUO' };

/** 整股的成交或五檔：回 code|頻道。零股、帳務與沒見過的格式回 null */
function subscriptionKey({ type, symbol, topic, desired }: SubscriptionItem): string | null {
    if (typeof type !== 'string' || typeof symbol !== 'string' || typeof topic !== 'string' || desired !== true) return null;
    const kind = Object.hasOwn(TOPIC_KINDS, type) ? TOPIC_KINDS[type] : undefined;
    const [head, version, market, any, exchange, code, ...rest] = topic.split('/');
    if (!kind || head !== kind || version !== 'v1' || market !== 'STK' || any !== '*' || !exchange || code !== symbol || rest.length) return null;
    return `${symbol}|${type}`;
}
export const channelKey = (code: string, channel: Channel): string => `${code}|${channel.toLowerCase()}`;

/** 目前的訂閱。找不到時，只有確定清單完整而且這個商品沒有看不懂的項目，才算沒有訂閱 */
export class SubscriptionList {
    constructor(private readonly found: ReadonlySet<string>, private readonly complete: boolean, private readonly unclear: ReadonlySet<string>) {}

    has(codes: readonly string[], channel: Channel): Tri {
        if (codes.some(code => this.found.has(channelKey(code, channel)))) return 'true';
        return this.complete && !codes.some(code => this.unclear.has(code)) ? 'false' : 'unknown';
    }
}

/** 合約欄位：前端型別還沒有的部分 */
export interface StockInfo extends ContractInfo {
    /** 一張的股數 */
    unit?: number;
    /** 處置股分盤撮合的間隔（分）；null 表示一般撮合 */
    disposition_match_interval_min?: number | null;
}

export class SidecarClient {
    constructor(private readonly http: HttpClient, private readonly base: string, private readonly send: SendMode, private readonly clock: Pick<Clock, 'after'>) {}

    private async json<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = READ_TIMEOUT_MS, accept: number[] = []): Promise<T> {
        const reply = await this.http.send({
            method, url: this.base + path, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs,
        });
        if ((reply.status < 200 || reply.status > 299) && !accept.includes(reply.status)) throw new SidecarHttpError(reply.status);
        return JSON.parse(reply.body) as T;
    }

    async info(): Promise<SidecarInfo> {
        const raw = await this.json<{ simulation?: unknown; instance_id?: unknown }>('GET', '/api/v1/info', undefined, 2_000);
        return {
            simulation: typeof raw?.simulation === 'boolean' ? raw.simulation : null,
            instanceId: typeof raw?.instance_id === 'string' && raw.instance_id ? raw.instance_id : null,
        };
    }

    async health(): Promise<SidecarHealth> {
        // 重新連線期間回 503，內容相同。時間是 UTC
        const raw = await this.json<{ last_maintenance?: unknown; session_recovering?: unknown }>('GET', '/api/v1/health', undefined, 2_000, [503]);
        return {
            lastMaintenance: typeof raw?.last_maintenance === 'string' ? raw.last_maintenance : null,
            recovering: raw?.session_recovering === true,
        };
    }

    /** partial、unavailable 或格式不對時回 null（不知道，不是沒有） */
    async subscriptions(): Promise<SubscriptionList | null> {
        const found = new Set<string>();
        const unclear = new Set<string>();
        const topics = new Set<string>();
        let nameless = false;
        for (let page = 0; page < MAX_PAGES; page++) {
            const offset = topics.size ? `&offset=${topics.size}` : '';
            const raw = await this.json<{ market_data?: unknown; matched?: unknown; items?: unknown; partial?: unknown; unavailable?: unknown }>(
                'GET', `/api/v1/monitor/subscriptions?limit=${SUBSCRIPTION_PAGE}${offset}`, undefined, 2_000);
            if (raw?.partial !== false || raw.unavailable !== false || !Array.isArray(raw.items)
                || typeof raw.matched !== 'number' || typeof raw.market_data !== 'number') return null;
            const before = topics.size;
            for (const item of raw.items as SubscriptionItem[]) {
                topics.add(typeof item?.topic === 'string' ? item.topic : JSON.stringify(item));
                const key = item && typeof item === 'object' ? subscriptionKey(item) : null;
                if (key) found.add(key);
                else if (typeof item?.symbol === 'string') unclear.add(item.symbol);
                else nameless = true;
            }
            // 行情訂閱全部都看懂了：其他項目（例如帳務）不影響判斷
            if (found.size >= raw.market_data) return new SubscriptionList(found, true, new Set());
            if (topics.size >= raw.matched) return new SubscriptionList(found, !nameless, unclear);
            // 還有沒列出的，但下一頁沒有新內容
            if (topics.size === before) break;
        }
        return new SubscriptionList(found, false, unclear);
    }

    async subscribe(contract: ContractRef, channel: Channel): Promise<void> {
        const reply = await this.json<{ success?: boolean }>('POST', '/api/v1/stream/subscribe',
            { ...contractBody(contract), quote_type: channel, intraday_odd: false });
        if (reply?.success !== true) throw new Error('subscribe rejected');
    }

    /** 退訂攔截用：原樣轉送並回傳原結果 */
    forwardUnsubscribe(body: string): Promise<HttpReply> {
        return this.http.send({ method: 'POST', url: `${this.base}/api/v1/stream/unsubscribe`, body, timeoutMs: 2_500 });
    }

    contractInfo(code: string, securityType: ContractRef['securityType']): Promise<StockInfo> {
        return this.json('GET', `/api/v1/data/contracts/${encodeURIComponent(code)}/info?security_type=${securityType}&region=TW`);
    }

    async snapshots(contracts: ContractRef[], timeoutMs = 2_000): Promise<Snapshot[]> {
        const rows = await this.json<unknown>('POST', '/api/v1/data/snapshots', { contracts: contracts.map(contractBody) }, timeoutMs);
        return Array.isArray(rows) ? rows as Snapshot[] : [];
    }

    async accounts(): Promise<Account[]> {
        const rows = await this.json<unknown>('GET', '/api/v1/auth/accounts');
        if (!Array.isArray(rows)) throw new Error('accounts');
        return rows as Account[];
    }

    /** 委託回報要先訂閱帳戶；沒有頁面開著時只有引擎會做 */
    subscribeTrade(account: Account): Promise<unknown> {
        return this.json('POST', '/api/v1/auth/subscribe_trade', accountSelector(account));
    }

    async trades(account: Account, refresh: boolean): Promise<Trade[]> {
        const rows = await this.json<unknown>('POST', '/api/v1/order/trades', { ...accountSelector(account), refresh },
            refresh ? REFRESH_TIMEOUT_MS : ORDERS_READ_TIMEOUT_MS);
        if (!Array.isArray(rows)) throw new Error('trades');
        return rows as Trade[];
    }

    /** 股數（Share），零股不會被截掉 */
    async positions(account: Account): Promise<StockPosition[]> {
        const rows = await this.json<unknown>('POST', '/api/v1/portfolio/position_unit', { ...accountSelector(account), unit: 'Share' }, POSITIONS_READ_TIMEOUT_MS);
        if (!Array.isArray(rows)) throw new Error('positions');
        return rows as StockPosition[];
    }

    /** 只送一次；呼叫返回時請求已交給 socket */
    placeOrder(body: { contract: unknown; stock_order: unknown }): Promise<HttpReply> {
        return this.mutate('/api/v1/order/place_order', body);
    }

    cancelOrder(tradeId: string): Promise<HttpReply> {
        return this.mutate('/api/v1/order/cancel_order', { trade_id: tradeId });
    }

    private mutate(path: string, body: unknown): Promise<HttpReply> {
        if (this.send !== 'simulation') throw new Error('送單未開啟');
        return this.http.send({ method: 'POST', url: this.base + path, body: JSON.stringify(body), timeoutMs: ORDER_TIMEOUT_MS, freshConnection: true });
    }

    openStream(handlers: SseHandlers): () => void {
        return openSse(`${this.base}/api/v1/stream/data?region=TW`, handlers, this.clock);
    }
}
