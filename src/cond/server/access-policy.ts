// src/cond/server/access-policy.ts — fork：存取控制（docs/fork/conditional-orders.md §8.1）。
//
// 固定順序：Host 允許清單 → token → 跨站檢查 → 方法、Content-Type、Content-Length → schema。

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { ApiFailure } from './api-error';

export const TOKEN_HEADER = 'x-cond-engine-token';
export const MAX_BODY = 64 * 1024;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? undefined : value);

/** 去掉 port；格式不對回 null */
function hostName(host: string | undefined): string | null {
    const m = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(host ?? '');
    return m ? m[1]!.toLowerCase() : null;
}

export function checkHost(headers: IncomingHttpHeaders, serverNames: readonly string[]): void {
    const name = hostName(headers.host);
    const allowed = name !== null && (LOCAL_HOSTS.includes(name) || serverNames.some(s =>
        // nginx server_name 的萬用字元只支援最前面的 *.
        (s.startsWith('*.') ? name.endsWith(s.slice(1)) && name.length > s.length - 1 : s === name)));
    if (!allowed) throw new ApiFailure('FORBIDDEN');
}

/** 沒有設定 token 時一律拒絕 */
export function checkToken(headers: IncomingHttpHeaders, token: string | null): void {
    const given = one(headers[TOKEN_HEADER]);
    const digest = (s: string) => createHash('sha256').update(s).digest();
    if (!token || !given || !timingSafeEqual(digest(given), digest(token))) throw new ApiFailure('FORBIDDEN');
}

export function checkOrigin(headers: IncomingHttpHeaders): void {
    const site = one(headers['sec-fetch-site']);
    if (site !== undefined && site !== 'same-origin' && site !== 'none') throw new ApiFailure('FORBIDDEN');
    const origin = one(headers.origin);
    if (origin === undefined) return;
    let host: string;
    try { host = new URL(origin).host; } catch { throw new ApiFailure('FORBIDDEN'); }
    // 瀏覽器會省略預設埠，Host 可能帶著
    if (host.toLowerCase() !== (headers.host ?? '').toLowerCase().replace(/:(80|443)$/, '')
        && host.toLowerCase() !== (headers.host ?? '').toLowerCase()) throw new ApiFailure('FORBIDDEN');
}

export function checkJsonBody(headers: IncomingHttpHeaders): void {
    if (!/^application\/json\s*(;|$)/i.test(one(headers['content-type']) ?? '')) throw new ApiFailure('INVALID_INPUT', 'Content-Type');
    const length = one(headers['content-length']);
    if (length !== undefined && !(Number(length) <= MAX_BODY)) throw new ApiFailure('INVALID_INPUT', 'Content-Length');
}
