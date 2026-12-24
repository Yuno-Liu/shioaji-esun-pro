// src/cond/server/http-api.ts — fork：HTTP 介面。路徑、請求與回應以 model.ts 的 ApiRoutes 為準。

import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApiRequest, ApiRoute } from '../core/model';
import { parseRequest } from '../core/schema';
import { checkHost, checkJsonBody, checkOrigin, checkToken, MAX_BODY } from './access-policy';
import { ApiFailure } from './api-error';
import type { Engine } from './engine';
import { Service } from './service';
import { interceptUnsubscribe } from './unsubscribe';

type Handlers = { [R in ApiRoute]: (service: Service, req: ApiRequest<R>, id: string) => unknown };

const HANDLERS: Handlers = {
    'GET /cond/v1/status': s => s.status(),
    'GET /cond/v1/plans': (s, req) => s.plans(req),
    'GET /cond/v1/plans/:id': (s, _req, id) => s.planDetail(id),
    'GET /cond/v1/events': (s, req) => s.events(req),
    'GET /cond/v1/closable': (s, req) => s.closable(req),
    'POST /cond/v1/drafts': (s, req) => s.draft(req),
    'POST /cond/v1/drafts/:id/arm': (s, req, id) => s.arm(id, req),
    'POST /cond/v1/plans/:id/pause': (s, req, id) => s.pause(id, req.rev),
    'POST /cond/v1/plans/:id/resume': (s, req, id) => s.resume(id, req),
    'POST /cond/v1/plans/:id/cancel': (s, req, id) => s.cancel(id, req.rev),
    'POST /cond/v1/plans/:id/confirm-offer': (s, req, id) => s.confirmOffer(id, req.rev),
    'POST /cond/v1/plans/:id/confirm': (s, req, id) => s.confirm(id, req.confirmDigest),
    'POST /cond/v1/plans/:id/acknowledge': (s, req, id) => s.acknowledge(id, req.rev),
    'POST /cond/v1/plans/:id/resolve': (s, req, id) => s.resolve(id, req),
    'POST /cond/v1/plans/:id/cancel-order': (s, req, id) => s.cancelOrder(id, req.intentKey),
    'POST /cond/v1/pause-all': (s, req) => s.pauseAll(req),
    'POST /cond/v1/resume-all': (s, req) => s.resumeAll(req.rev),
    'POST /cond/v1/leases': (s, req) => s.lease(req),
    'POST /cond/v1/browsers/:id/dismiss': (s, _req, id) => s.dismissBrowser(id),
};
export const ROUTES = Object.keys(HANDLERS) as ApiRoute[];

/** 網站開放給其他裝置又沒有密碼時拒絕：會讓引擎開始送單或解除保護的動作 */
export const GUARDED: ReadonlySet<ApiRoute> = new Set<ApiRoute>([
    'POST /cond/v1/drafts/:id/arm', 'POST /cond/v1/plans/:id/resume', 'POST /cond/v1/plans/:id/confirm',
    'POST /cond/v1/plans/:id/resolve', 'POST /cond/v1/resume-all', 'POST /cond/v1/browsers/:id/dismiss',
]);

const TABLE = ROUTES.map(route => {
    const [method, path] = route.split(' ') as [string, string];
    return { route, method, pattern: new RegExp(`^${path.replace(':id', '([^/]+)')}$`) };
});

const NUMERIC_QUERY = new Set(['rev', 'after']);
/** 查詢參數轉成物件交給 parseRequest；重複的參數拒絕 */
function queryObject(q: URLSearchParams): Record<string, unknown> {
    const out: [string, unknown][] = [];
    for (const [key, value] of q) {
        if (q.getAll(key).length > 1) throw new ApiFailure('INVALID_INPUT', key);
        out.push([key, NUMERIC_QUERY.has(key) && /^\d{1,15}$/.test(value) ? Number(value) : value]);
    }
    return Object.fromEntries(out);
}

function run<R extends ApiRoute>(route: R, service: Service, input: unknown, id: string): unknown {
    const parsed = parseRequest(route, input);
    if (!parsed.ok) throw ApiFailure.from(parsed);
    return HANDLERS[route](service, parsed.value, id);
}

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
            // 安全模式照樣回 200：重啟不一定會好，不可讓容器健康檢查當成要重啟；部署腳本另外看 safeMode
            const { writable } = engine.host;
            return send(res, 200, JSON.stringify({ ok: true, ready: engine.ready && writable, safeMode: !writable }));
        }
        const unsubscribing = pathname === '/api/v1/stream/unsubscribe' && req.method === 'POST';
        try {
            checkToken(req.headers, engine.config.token);
        } catch (error) {
            if (!unsubscribing) throw error;
            // 兩個容器的 token 不一致時不可讓全站退訂失敗：nginx 收到 502 會改送 sidecar
            await drain(req);
            if (!req.complete) res.setHeader('Connection', 'close');
            return send(res, 502, JSON.stringify({ success: false, message: 'engine unavailable' }));
        }
        checkOrigin(req.headers);
        if (unsubscribing) {
            checkJsonBody(req.headers);
            return this.unsubscribe(await readBody(req), res);
        }
        const matches = TABLE.filter(r => r.pattern.test(pathname));
        if (!matches.length) throw new ApiFailure('NOT_FOUND');
        const found = matches.find(r => r.method === req.method);
        if (!found) throw new ApiFailure('INVALID_INPUT', 'method');
        const { route, method, pattern } = found;
        let input: unknown;
        if (method === 'POST') {
            checkJsonBody(req.headers);
            input = parseJson(await readBody(req));
        } else {
            input = queryObject(url.searchParams);
        }
        if (GUARDED.has(route)) service.exposed();
        const raw = pattern.exec(pathname)![1];
        let id = '';
        if (raw !== undefined) {
            try { id = decodeURIComponent(raw); } catch { throw new ApiFailure('NOT_FOUND'); }
            if (!/^[\w.:#-]{1,100}$/.test(id)) throw new ApiFailure('NOT_FOUND');
        }
        send(res, 200, JSON.stringify(await run(route, service, input, id)));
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
