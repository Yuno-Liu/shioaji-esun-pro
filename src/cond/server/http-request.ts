// src/cond/server/http-request.ts — fork：對 sidecar 的 HTTP 請求。
//
// 使用 node:http 而不是 fetch：要能分辨「連線還沒建立」（確定沒送出）與「已送出但沒有結果」，
// 並且確保不會自動重送。

import http from 'node:http';
import type { Clock } from './clock';

export interface HttpReply { status: number; body: string; contentType: string }

/** sent=false：連線從未建立，請求確定沒有離開 */
export class RequestError extends Error {
    constructor(readonly kind: 'timeout' | 'network' | 'tooLarge', readonly sent: boolean) {
        super(kind);
    }
}

export interface RequestOptions {
    method: 'GET' | 'POST';
    url: string;
    body?: string;
    timeoutMs: number;
    /** 委託與刪單用新連線：重用的連線可能已被對方關閉，會讓「有沒有送出」變成不明 */
    freshConnection?: boolean;
    maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

export class HttpClient {
    private readonly agent = new http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });
    private readonly active = new Set<http.ClientRequest>();

    constructor(private readonly clock: Clock) {}

    get pending(): number { return this.active.size; }

    /** 同步送出（呼叫返回時請求已交給 socket），回傳等待回應的 promise */
    send(options: RequestOptions): Promise<HttpReply> {
        return new Promise((resolve, reject) => {
            let connected = false;
            let done = false;
            const finish = (settle: () => void) => {
                if (done) return;
                done = true;
                cancelTimer();
                this.active.delete(req);
                settle();
            };
            const fail = (kind: RequestError['kind']) => finish(() => {
                reject(new RequestError(kind, connected));
                req.destroy();
            });
            const req = http.request(options.url, {
                method: options.method,
                agent: options.freshConnection ? false : this.agent,
                headers: options.body === undefined
                    ? { Accept: 'application/json' }
                    : { Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(options.body) },
            }, res => {
                const chunks: Buffer[] = [];
                let size = 0;
                res.on('data', (chunk: Buffer) => {
                    size += chunk.length;
                    if (size > (options.maxBytes ?? DEFAULT_MAX_BYTES)) return fail('tooLarge');
                    chunks.push(chunk);
                });
                res.on('end', () => finish(() => resolve({
                    status: res.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString('utf8'),
                    contentType: res.headers['content-type'] ?? 'application/json',
                })));
                res.on('aborted', () => fail('network'));
                res.on('error', () => fail('network'));
            });
            const cancelTimer = this.clock.after(options.timeoutMs, () => fail('timeout'));
            this.active.add(req);
            req.on('socket', socket => {
                if (socket.connecting) socket.once('connect', () => { connected = true; });
                else connected = true;
            });
            req.on('error', () => fail('network'));
            req.end(options.body);
        });
    }

    close(): void {
        for (const req of [...this.active]) req.destroy();
        this.agent.destroy();
    }
}
