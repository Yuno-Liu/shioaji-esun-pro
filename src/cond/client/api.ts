// src/cond/client/api.ts — fork：條件單伺服器 /cond/v1/ 的型別化用戶端（手機與桌面共用）。
//
// 用法
//   const r = await condApi.pause(plan.id, plan.rev);
//   if (r.ok) applyPlanView(r.value);              // store.ts：立即更新畫面
//   else show(condFailureText(r.failure));
//
// 一律回傳 CondResult、不丟例外（路徑參數寫錯除外）。失敗分成三種，畫面要分開處理：
//   unreachable     沒有連到引擎，這次的動作確定沒有執行。目前狀態未知，不可把舊清單當成現況。
//   rejected        引擎（code 有值）明確拒絕，沒有執行。code 對照 API_ERRORS；code 為 null 是新版引擎的錯誤碼。
//   unknownOutcome  寫入已送出但沒有收到可信的回應，可能已執行。**不可自動重送**：先 refreshCond() 讀目前狀態，
//                   再由使用者決定。只有會改變狀態的請求才會出現；讀取、drafts、confirm-offer、leases 不會。
// 這個檔案不重試任何請求；全部暫停的重試由 risk-lease.ts 負責（重複執行沒有副作用）。
//
// 同源的 /cond/（nginx 注入 token）；原生桌面 App 沒有這個路徑，呼叫端以 isTauri 略過。

import {
    API_ERRORS, type ApiErrorCode, type ApiRequest, type ApiResponse, type ApiRoute, type ReasonCode, type ResolveDecision, type WarningCode,
} from '../core/model';
import { noteEngineAbsent, noteEngineContact } from './engine-link';

export type CondCause =
    /** 瀏覽器回報離線，沒有送出 */
    | 'offline'
    | 'network'
    | 'timeout'
    /** 呼叫端取消 */
    | 'aborted'
    /** 404、405 或回了網頁：這個網站沒有條件單伺服器 */
    | 'notDeployed'
    /** 5xx 而且不是引擎的錯誤格式：引擎停止或重新啟動中 */
    | 'gateway'
    /** 其他 4xx：被網站（nginx、登入）擋下 */
    | 'blocked'
    /** 2xx 但內容不是預期的格式 */
    | 'badResponse';

export type CondFailure =
    | { kind: 'unreachable'; cause: CondCause; status: number | null }
    | { kind: 'unknownOutcome'; cause: CondCause; status: number | null }
    | {
        kind: 'rejected'; code: ApiErrorCode | null; status: number; message: string;
        field?: string; detail?: Record<string, string | number | boolean | null>;
    };

export type CondResult<T> = { ok: true; value: T } | { ok: false; failure: CondFailure };

export interface CondRequestOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

/** 路徑含 :id 的請求要另外帶 id */
export type CondArgs<R extends ApiRoute> = R extends `${string}:id${string}`
    ? { id: string; req: ApiRequest<R> }
    : { req: ApiRequest<R> };

export const COND_READ_TIMEOUT_MS = 8_000;
export const COND_WRITE_TIMEOUT_MS = 15_000;

/** 不改變條件或委託的 POST：沒有回應時視為沒連到，不必當成結果不明 */
const SAFE_POSTS: ReadonlySet<ApiRoute> = new Set<ApiRoute>([
    'POST /cond/v1/drafts', 'POST /cond/v1/plans/:id/confirm-offer', 'POST /cond/v1/leases',
]);

/** 回應至少要有的欄位：少了就當成格式不對，不交給畫面 */
const REQUIRED: { [R in ApiRoute]: readonly (keyof ApiResponse<R> & string)[] } = {
    'GET /cond/v1/status': ['rev', 'send', 'pausedAll', 'entryStopped', 'accounts', 'features', 'exposure', 'attention'],
    'GET /cond/v1/plans': ['rev', 'plans'],
    'GET /cond/v1/plans/:id': ['plan', 'leaves', 'intents', 'cancels', 'history', 'candidates'],
    'GET /cond/v1/events': ['events', 'next'],
    'GET /cond/v1/closable': ['position', 'held', 'available'],
    'POST /cond/v1/drafts': ['draftId', 'digest', 'previews', 'expiresAt'],
    'POST /cond/v1/drafts/:id/arm': ['rev', 'planIds'],
    'POST /cond/v1/plans/:id/pause': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/resume': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/cancel': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/confirm-offer': ['planId', 'orders', 'priceRange', 'expiresAt', 'confirmDigest'],
    'POST /cond/v1/plans/:id/confirm': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/acknowledge': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/resolve': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/plans/:id/cancel-order': ['plan', 'leaves', 'intents', 'cancels'],
    'POST /cond/v1/pause-all': ['rev', 'paused', 'alreadyDispatched'],
    'POST /cond/v1/resume-all': ['rev', 'resumed'],
    'POST /cond/v1/leases': ['leaseUntil', 'watched', 'engineExits', 'conflicts'],
    'POST /cond/v1/browsers/:id/dismiss': ['rev'],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}

/** 引擎的錯誤格式 { error: { code, message } }；不是就回 null */
function engineError(body: unknown, status: number): Extract<CondFailure, { kind: 'rejected' }> | null {
    const e = isObject(body) ? body.error : undefined;
    if (!isObject(e) || typeof e.code !== 'string') return null;
    const known = Object.hasOwn(API_ERRORS, e.code) ? e.code as ApiErrorCode : null;
    // 不認得的 5xx 不能當成「確定沒執行」
    if (!known && status >= 500) return null;
    return {
        kind: 'rejected', code: known, status,
        message: typeof e.message === 'string' && e.message ? e.message : known ? API_ERRORS[known].text : `條件單伺服器拒絕（${e.code}）`,
        ...(typeof e.field === 'string' ? { field: e.field } : {}),
        ...(isObject(e.detail) ? { detail: e.detail as Record<string, string | number | boolean | null> } : {}),
    };
}

function classify<R extends ApiRoute>(route: R, status: number, contentType: string, text: string): CondResult<ApiResponse<R>> {
    const mutates = route.startsWith('POST ') && !SAFE_POSTS.has(route);
    const fail = (cause: CondCause, maybeDone: boolean): CondResult<ApiResponse<R>> =>
        ({ ok: false, failure: { kind: maybeDone && mutates ? 'unknownOutcome' : 'unreachable', cause, status } });
    const body = parseJson(text);
    if (status >= 200 && status < 300 && isObject(body) && REQUIRED[route].every(k => k in body)) {
        noteEngineContact();
        return { ok: true, value: body as unknown as ApiResponse<R> };
    }
    if (status >= 400) {
        const rejected = engineError(body, status);
        if (rejected) {
            // 沒有設定 token 時引擎拒絕所有請求：不能用，不算連上過，入口與鎖單說明才不會出現
            if (rejected.code !== 'FORBIDDEN') noteEngineContact();
            return { ok: false, failure: rejected };
        }
    }
    const html = /\btext\/html\b/i.test(contentType) || /^\s*</.test(text);
    if (status === 404 || status === 405 || (status < 400 && html)) {
        noteEngineAbsent();
        return fail('notDeployed', false);
    }
    if (status >= 500 || status === 408) return fail('gateway', true);
    if (status >= 400) return fail('blocked', false);
    return fail('badResponse', true);
}

/** 低階請求；一般用下面的 condApi */
export async function condRequest<R extends ApiRoute>(route: R, args: CondArgs<R>, options: CondRequestOptions = {}): Promise<CondResult<ApiResponse<R>>> {
    const [method, template] = route.split(' ') as ['GET' | 'POST', string];
    const req = args.req as Record<string, unknown>;
    let path = template;
    if (template.includes(':id')) {
        const id = (args as { id?: string }).id;
        if (!id) throw new Error(`缺少 id：${route}`);
        path = template.replace(':id', encodeURIComponent(id));
    }
    if (method === 'GET') {
        const query = new URLSearchParams();
        for (const [k, v] of Object.entries(req)) if (v !== undefined && v !== null) query.set(k, String(v));
        const qs = query.toString();
        if (qs) path += `?${qs}`;
    }
    const mutates = method === 'POST' && !SAFE_POSTS.has(route);
    const unsent = (cause: CondCause): CondResult<ApiResponse<R>> => ({ ok: false, failure: { kind: 'unreachable', cause, status: null } });
    if (options.signal?.aborted) return unsent('aborted');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return unsent('offline');

    const abort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort.abort(); }, options.timeoutMs ?? (mutates ? COND_WRITE_TIMEOUT_MS : COND_READ_TIMEOUT_MS));
    const onAbort = () => abort.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
        const res = await fetch(path, {
            method,
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
            ...(method === 'POST' ? { body: JSON.stringify(req) } : {}),
            signal: abort.signal,
        });
        const text = await res.text();
        return classify(route, res.status, res.headers.get('content-type') ?? '', text);
    } catch {
        const cause: CondCause = timedOut ? 'timeout' : options.signal?.aborted ? 'aborted' : 'network';
        return { ok: false, failure: { kind: mutates ? 'unknownOutcome' : 'unreachable', cause, status: null } };
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}

type Req<R extends ApiRoute> = ApiRequest<R>;
const none = { req: {} as Record<string, never> };

/** ApiRoutes 的每一條路由各一個函式 */
export const condApi = {
    status: (o?: CondRequestOptions) => condRequest('GET /cond/v1/status', none, o),
    /** rev 帶上次的值；沒有變動時 plans 為 null */
    plans: (rev?: number, o?: CondRequestOptions) => condRequest('GET /cond/v1/plans', { req: { rev } }, o),
    plan: (id: string, o?: CondRequestOptions) => condRequest('GET /cond/v1/plans/:id', { id, ...none }, o),
    events: (after?: number, o?: CondRequestOptions) => condRequest('GET /cond/v1/events', { req: { after } }, o),
    closable: (accountKey: string, code: string, o?: CondRequestOptions) => condRequest('GET /cond/v1/closable', { req: { accountKey, code } }, o),
    createDraft: (req: Req<'POST /cond/v1/drafts'>, o?: CondRequestOptions) => condRequest('POST /cond/v1/drafts', { req }, o),
    arm: (draftId: string, digest: string, acknowledged: WarningCode[], o?: CondRequestOptions) =>
        condRequest('POST /cond/v1/drafts/:id/arm', { id: draftId, req: { digest, acknowledged } }, o),
    pause: (id: string, rev: number, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/pause', { id, req: { rev } }, o),
    resume: (id: string, rev: number, acknowledged: ReasonCode[], o?: CondRequestOptions) =>
        condRequest('POST /cond/v1/plans/:id/resume', { id, req: { rev, acknowledged } }, o),
    cancel: (id: string, rev: number, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/cancel', { id, req: { rev } }, o),
    confirmOffer: (id: string, rev: number, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/confirm-offer', { id, req: { rev } }, o),
    confirm: (id: string, confirmDigest: string, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/confirm', { id, req: { confirmDigest } }, o),
    /** 使用者已看過 plan.alert */
    acknowledge: (id: string, rev: number, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/acknowledge', { id, req: { rev } }, o),
    resolve: (id: string, intentKey: string, decision: ResolveDecision, o?: CondRequestOptions) =>
        condRequest('POST /cond/v1/plans/:id/resolve', { id, req: { intentKey, decision } }, o),
    /** 刪除引擎送出且仍在場上的委託 */
    cancelIntentOrder: (id: string, intentKey: string, o?: CondRequestOptions) => condRequest('POST /cond/v1/plans/:id/cancel-order', { id, req: { intentKey } }, o),
    pauseAll: (reason: Req<'POST /cond/v1/pause-all'>['reason'], o?: CondRequestOptions) => condRequest('POST /cond/v1/pause-all', { req: { reason } }, o),
    resumeAll: (rev: number, o?: CondRequestOptions) => condRequest('POST /cond/v1/resume-all', { req: { rev } }, o),
    lease: (req: Req<'POST /cond/v1/leases'>, o?: CondRequestOptions) => condRequest('POST /cond/v1/leases', { req }, o),
    dismissBrowser: (clientId: string, o?: CondRequestOptions) => condRequest('POST /cond/v1/browsers/:id/dismiss', { id: clientId, ...none }, o),
} as const;

export const COND_UNREACHABLE_TEXT = '無法連線條件單伺服器，目前狀態未知';

/** 給使用者看的失敗說明 */
export function condFailureText(f: CondFailure): string {
    if (f.kind === 'rejected') return f.message;
    if (f.kind === 'unknownOutcome') return '沒有收到條件單伺服器的確認，可能已經執行；請先看目前狀態，不要重複送出';
    if (f.cause === 'notDeployed') return '這個網站沒有啟用條件單伺服器';
    if (f.cause === 'offline') return `裝置目前離線；${COND_UNREACHABLE_TEXT}`;
    if (f.cause === 'blocked') return `請求被網站擋下（HTTP ${f.status}）`;
    return COND_UNREACHABLE_TEXT;
}
