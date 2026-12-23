// src/cond/server/http-api.ts — fork：HTTP 介面。路徑、請求與回應以 model.ts 的 ApiRoutes 為準。

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApiRoute } from '../core/model';
import { checkHost, checkJsonBody, checkOrigin, checkToken, MAX_BODY } from './access-policy';
import { ApiFailure } from './api-error';
import type { Engine } from './engine';
import * as schema from './schema';
import { Service } from './service';
import { interceptUnsubscribe } from './unsubscribe';

interface Call { id: string; query: URLSearchParams; body: unknown }
type Handler = (service: Service, call: Call) => unknown;
interface Route { handler: Handler; /** 網站開放給其他裝置又沒有密碼時拒絕 */ guarded: boolean }

const { body, query, pathId } = schema;
const open = (handler: Handler): Route => ({ handler, guarded: false });
const guarded = (handler: Handler): Route => ({ handler, guarded: true });

export const ROUTES: Readonly<Record<ApiRoute, Route>> = {
    'GET /cond/v1/status': open((s, c) => { query.none(c.query); return s.status(); }),
    'GET /cond/v1/plans': open((s, c) => s.plans(query.plans(c.query))),
    'GET /cond/v1/plans/:id': open((s, c) => { query.none(c.query); return s.planDetail(c.id); }),
    'GET /cond/v1/events': open((s, c) => s.events(query.events(c.query))),
    'GET /cond/v1/closable': open((s, c) => s.closable(query.closable(c.query))),
    'POST /cond/v1/drafts': open((s, c) => s.draft(body.draft(c.body))),
    'POST /cond/v1/drafts/:id/arm': guarded((s, c) => s.arm(c.id, body.arm(c.body))),
    'POST /cond/v1/plans/:id/pause': open((s, c) => s.pause(c.id, body.rev(c.body).rev)),
    'POST /cond/v1/plans/:id/resume': guarded((s, c) => s.resume(c.id, body.resume(c.body))),
    'POST /cond/v1/plans/:id/cancel': open((s, c) => s.cancel(c.id, body.rev(c.body).rev)),
    'POST /cond/v1/plans/:id/confirm-offer': open((s, c) => s.confirmOffer(c.id, body.rev(c.body).rev)),
    'POST /cond/v1/plans/:id/confirm': guarded((s, c) => s.confirm(c.id, body.confirm(c.body).confirmDigest)),
    'POST /cond/v1/plans/:id/resolve': guarded((s, c) => s.resolve(c.id, body.resolve(c.body))),
    'POST /cond/v1/plans/:id/cancel-order': open((s, c) => s.cancelOrder(c.id, body.cancelOrder(c.body).intentKey)),
    'POST /cond/v1/pause-all': open((s, c) => s.pauseAll(body.pauseAll(c.body))),
    'POST /cond/v1/resume-all': guarded((s, c) => s.resumeAll(body.rev(c.body).rev)),
    'POST /cond/v1/leases': open((s, c) => s.lease(body.lease(c.body))),
    'POST /cond/v1/browsers/:id/dismiss': guarded((s, c) => { body.empty(c.body); return s.dismissBrowser(c.id); }),
};

const TABLE = Object.entries(ROUTES).map(([key, route]) => {
    const [method, path] = key.split(' ') as [string, string];
    return { key, method, route, pattern: new RegExp(`^${path.replace(':id', '([^/]+)')}$`) };
});

function send(res: ServerResponse, status: number, text: string, contentType = 'application/json; charset=utf-8'): void {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, {
        'Content-Type': contentType, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            // 沒有 Content-Length（chunked）時以實際大小為準
            if (size > MAX_BODY) reject(new ApiFailure('INVALID_INPUT', 'Content-Length'));
            else chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
        req.on('close', () => reject(new Error('closed')));
    });
}

const DRAIN_BYTES = 1024 * 1024;
const DRAIN_MS = 1_000;

/** 讀掉剩下的內容再回應：還有沒讀的資料就關閉連線，對方會收到 RST 而看不到錯誤內容。有大小與時間上限 */
function drain(req: IncomingMessage): Promise<void> {
    return new Promise(resolve => {
        if (req.complete || req.destroyed) { resolve(); return; }
        const timer = setTimeout(resolve, DRAIN_MS);
        const done = () => { clearTimeout(timer); resolve(); };
        let size = 0;
        req.on('data', (chunk: Buffer) => { size += chunk.length; if (size > DRAIN_BYTES) done(); });
        req.on('end', done);
        req.on('close', done);
        req.resume();
    });
}

function parseJson(text: string): unknown {
    try { return JSON.parse(text); } catch { throw new ApiFailure('INVALID_INPUT', 'body'); }
}

export class ApiServer {
    private readonly server: http.Server;
    private readonly service: Service;

    constructor(private readonly engine: Engine) {
        this.service = new Service(engine);
        this.server = http.createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
            this.handle(req, res).catch((error: unknown) => this.fail(req, res, error)).catch(() => { res.destroy(); });
        });
    }

    listen(host: string, port: number): Promise<number> {
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(port, host, () => resolve((this.server.address() as AddressInfo).port));
        });
    }

    close(): Promise<void> {
        return new Promise(resolve => {
            this.server.close(() => resolve());
            this.server.closeAllConnections();
        });
    }

    private async fail(req: IncomingMessage, res: ServerResponse, error: unknown): Promise<void> {
        if (error instanceof ApiFailure) {
            await drain(req);
            // 沒讀完的本文不可留給下一個請求
            if (!req.complete) res.setHeader('Connection', 'close');
            send(res, error.status, JSON.stringify(error.body()));
            return;
        }
        // 不記錯誤內容：可能含券商回應
        this.engine.log.warn('requestFailed', { kind: error instanceof Error ? error.name : 'unknown' });
        // 可能已經執行到一半：刻意不用 API_ERRORS 的代碼，client/api.ts 才會當成「結果不明」而不是「確定沒執行」
        send(res, 500, JSON.stringify({ error: { code: 'INTERNAL', message: '伺服器發生錯誤，請重新整理後確認目前狀態' } }));
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const { engine, service } = this;
        const target = req.url ?? '';
        const url = target.startsWith('/') && !target.startsWith('//') ? new URL(target, 'http://engine') : null;
        if (!url) throw new ApiFailure('NOT_FOUND');
        const { pathname } = url;

        checkHost(req.headers, engine.config.serverNames);
        if (pathname === '/cond/healthz' && req.method === 'GET') {
            return send(res, 200, JSON.stringify({ ok: true, ready: engine.ready, safeMode: !engine.host.writable }));
        }
        if (pathname === '/api/v1/stream/unsubscribe' && req.method === 'POST') {
            // 與直接呼叫 sidecar 的權限相同，所以不要求 token；其他檢查照舊
            checkOrigin(req.headers);
            checkJsonBody(req.headers);
            return this.unsubscribe(await readBody(req), res);
        }

        checkToken(req.headers, engine.config.token);
        checkOrigin(req.headers);
        const matches = TABLE.filter(r => r.pattern.test(pathname));
        if (!matches.length) throw new ApiFailure('NOT_FOUND');
        const found = matches.find(r => r.method === req.method);
        if (!found) throw new ApiFailure('INVALID_INPUT', 'method');
        let payload: unknown = null;
        if (found.method === 'POST') {
            checkJsonBody(req.headers);
            payload = parseJson(await readBody(req));
        }
        if (found.route.guarded) service.exposed();
        const raw = found.pattern.exec(pathname)![1];
        let id = '';
        if (raw !== undefined) {
            try { id = pathId(decodeURIComponent(raw)); } catch { throw new ApiFailure('NOT_FOUND'); }
        }
        const result = await found.route.handler(service, { id, query: url.searchParams, body: payload });
        send(res, 200, JSON.stringify(result));
    }

    private async unsubscribe(raw: string, res: ServerResponse): Promise<void> {
        const { feed, client, log } = this.engine;
        try {
            const reply = await interceptUnsubscribe(raw, feed, client);
            if (reply.kept) log.info('unsubscribeKept');
            send(res, reply.status, reply.body, reply.contentType);
        } catch {
            // nginx 收到 502 會改送 sidecar
            send(res, 502, JSON.stringify({ success: false, message: 'sidecar unreachable' }));
        }
    }
}
