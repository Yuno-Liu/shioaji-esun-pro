// src/cond/server/unsubscribe.ts — fork：退訂攔截（docs/fork/conditional-orders.md §6.2）。
//
// 訂閱由整個 sidecar 共用，任何頁面退訂都會讓引擎斷行情。nginx 先把退訂交給引擎：
// 正在監看的商品回與 sidecar 相同格式的成功、不轉送；其他原樣轉送並回傳原結果。

import type { Feed } from './feed';
import type { HttpReply } from './http-request';
import type { SidecarClient } from './sidecar-client';

export async function interceptUnsubscribe(raw: string, feed: Pick<Feed, 'watches'>, client: Pick<SidecarClient, 'forwardUnsubscribe'>): Promise<HttpReply & { kept: boolean }> {
    let body: unknown;
    // 看不懂的內容交給 sidecar 判斷與回錯
    try { body = JSON.parse(raw); } catch { body = null; }
    const request = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const { code, target_code: target, intraday_odd: odd } = request;
    const watched = [code, target].some(c => typeof c === 'string' && feed.watches(c.trim().toUpperCase()));
    if (watched && odd !== true) {
        const reply = {
            success: true, message: 'Unsubscription successful',
            subscription: {
                security_type: request.security_type ?? 'STK', exchange: request.exchange ?? null, code, target_code: target ?? null,
                quote_type: request.quote_type ?? 'Tick', intraday_odd: false,
            },
        };
        return { status: 200, contentType: 'application/json', body: JSON.stringify(reply), kept: true };
    }
    return { ...await client.forwardUnsubscribe(raw), kept: false };
}
