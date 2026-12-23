// src/cond/server/sidecar-client.ts — fork：永豐 sidecar 的端點與逾時。
//
// 只有這個檔案知道下單與刪單的路徑；影子模式（COND_ENGINE_SEND=off）在這裡就擋下，不建立連線。

import type { Trade } from '../../lib/types/order';
import type { Account, StockPosition } from '../../lib/types/portfolio';
import type { ContractInfo } from '../../lib/types/contract';
import type { Snapshot } from '../../lib/types/market';
import type { ContractRef, SendMode } from '../core/model';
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

/** 訂閱清單的一項：code 與頻道；看不懂的格式回 null */
function subscriptionKey(item: unknown): string | null {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    const nested = (rec.contract && typeof rec.contract === 'object' ? rec.contract : {}) as Record<string, unknown>;
    const code = rec.code ?? nested.code;
    const kind = rec.quote_type ?? rec.type ?? rec.kind;
    if (typeof code !== 'string' || typeof kind !== 'string') return null;
    if (rec.intraday_odd === true) return `${code}|odd`;
    return `${code}|${kind.toLowerCase().replace(/[^a-z]/g, '')}`;
}
export const channelKey = (code: string, channel: Channel): string => `${code}|${channel.toLowerCase()}`;

export class SidecarClient {
    constructor(private readonly http: HttpClient, private readonly base: string, private readonly send: SendMode) {}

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
        // 重新連線期間回 503，內容相同
        const raw = await this.json<{ last_maintenance?: unknown; session_recovering?: unknown }>('GET', '/api/v1/health', undefined, 2_000, [503]);
        return {
            lastMaintenance: typeof raw?.last_maintenance === 'string' ? raw.last_maintenance : null,
            recovering: raw?.session_recovering === true,
        };
    }

    /** 目前的訂閱；partial、unavailable、分頁不完整或格式看不懂時回 null（不知道，不是沒有） */
    async subscriptions(): Promise<Set<string> | null> {
        const keys = new Set<string>();
        let seen = 0;
        let parsed = 0;
        for (let page = 0; page < MAX_PAGES; page++) {
            const raw = await this.json<{ total?: unknown; market_data?: unknown; items?: unknown; partial?: unknown; unavailable?: unknown }>(
                'GET', `/api/v1/monitor/subscriptions?limit=${SUBSCRIPTION_PAGE}&offset=${seen}`, undefined, 2_000);
            if (raw?.partial !== false || raw.unavailable !== false || !Array.isArray(raw.items) || typeof raw.total !== 'number') return null;
            for (const item of raw.items) {
                const key = subscriptionKey(item);
                if (!key) continue;
                keys.add(key);
                parsed += 1;
            }
            seen += raw.items.length;
            // 有行情訂閱看不懂時，「找不到」不能當成沒有
            if (seen >= raw.total) return parsed < (typeof raw.market_data === 'number' ? raw.market_data : seen) ? null : keys;
            if (!raw.items.length) return null;
        }
        return null;
    }

    async subscribe(contract: ContractRef, channel: Channel): Promise<void> {
        const reply = await this.json<{ success?: boolean }>('POST', '/api/v1/stream/subscribe',
            { ...contractBody(contract), quote_type: channel, intraday_odd: false });
        if (reply?.success === false) throw new Error('subscribe rejected');
    }

    /** 退訂攔截用：原樣轉送並回傳原結果 */
    forwardUnsubscribe(body: string): Promise<HttpReply> {
        return this.http.send({ method: 'POST', url: `${this.base}/api/v1/stream/unsubscribe`, body, timeoutMs: 2_500 });
    }

    contractInfo(code: string, securityType: ContractRef['securityType']): Promise<ContractInfo> {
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
        const rows = await this.json<unknown>('POST', '/api/v1/portfolio/position_unit', { ...accountSelector(account), unit: 'Share' }, 2_000);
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
        return openSse(`${this.base}/api/v1/stream/data?region=TW`, handlers);
    }
}
