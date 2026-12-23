// src/cond/server/sse.ts — fork：SSE 用戶端（Node 22 沒有內建 EventSource）。

import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';

export interface SseMessage { event: string; data: string }

const MAX_BUFFER = 1024 * 1024;

/** 逐段解析；支援 CRLF、跨封包切斷的行與中文、多行 data、註解行 */
export class SseParser {
    private readonly decoder = new StringDecoder('utf8');
    private buffer = '';
    private event = '';
    private data: string[] = [];

    constructor(private readonly onMessage: (message: SseMessage) => void) {}

    push(chunk: Buffer): void {
        this.buffer += this.decoder.write(chunk);
        let start = 0;
        for (;;) {
            const end = this.buffer.indexOf('\n', start);
            if (end < 0) break;
            this.line(this.buffer.slice(start, this.buffer[end - 1] === '\r' && end > start ? end - 1 : end));
            start = end + 1;
        }
        this.buffer = this.buffer.slice(start);
        if (this.buffer.length > MAX_BUFFER) throw new Error('SSE 單行過長');
    }

    private line(line: string): void {
        if (line === '') {
            if (this.data.length) this.onMessage({ event: this.event || 'message', data: this.data.join('\n') });
            this.event = '';
            this.data = [];
            return;
        }
        if (line.startsWith(':')) return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(line[colon + 1] === ' ' ? colon + 2 : colon + 1);
        if (field === 'event') this.event = value;
        else if (field === 'data') this.data.push(value);
    }
}

export interface SseHandlers {
    onOpen(): void;
    /** 任何位元組（含註解形式的心跳）都算活動 */
    onActivity(): void;
    onMessage(message: SseMessage): void;
    /** 每條連線最多呼叫一次 */
    onClose(): void;
}

/** 開一條 SSE 連線；回傳關閉函式（主動關閉不會觸發 onClose） */
export function openSse(url: string, handlers: SseHandlers): () => void {
    let closed = false;
    const end = () => {
        if (closed) return;
        closed = true;
        req.destroy();
        handlers.onClose();
    };
    const req = http.request(url, { agent: false, headers: { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' } }, res => {
        if (closed) return;
        if (res.statusCode !== 200) return end();
        res.socket.setKeepAlive(true, 30_000);
        handlers.onOpen();
        const parser = new SseParser(handlers.onMessage);
        res.on('data', (chunk: Buffer) => {
            if (closed) return;
            handlers.onActivity();
            try { parser.push(chunk); } catch { end(); }
        });
        res.on('end', end);
        res.on('close', end);
        res.on('error', end);
    });
    req.on('error', end);
    req.end();
    return () => {
        closed = true;
        req.destroy();
    };
}
