// 條件單 API 用戶端：成功／連不到引擎／引擎拒絕／寫入結果不明 要分得開；不重試；逾時
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ERRORS } from '../core/model';
import { COND_WRITE_TIMEOUT_MS, condApi, condFailureText, type CondFailure } from './api';
import { engineSeen, resetEngineLinkForTest } from './engine-link';

const fetchMock = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const html = (status: number) => new Response('<!doctype html><html></html>', { status, headers: { 'content-type': 'text/html' } });
const planView = { plan: { id: 'p1', rev: 2, status: 'paused' }, leaves: [], intents: [], cancels: [] };
const failureOf = async (p: Promise<{ ok: boolean; failure?: CondFailure }>) => {
    const r = await p;
    if (r.ok) throw new Error('預期失敗');
    return r.failure!;
};

beforeEach(() => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    resetEngineLinkForTest();
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('請求格式', () => {
    it('GET：查詢參數、不快取、沒有本文；沒給的 rev 不送', async () => {
        fetchMock.mockImplementation(async () => json({ rev: 3, plans: null }));
        await condApi.plans();
        await condApi.plans(3);
        await condApi.closable('k', '2330').catch(() => undefined);
        expect(fetchMock.mock.calls.map(c => c[0])).toEqual(['/cond/v1/plans', '/cond/v1/plans?rev=3', '/cond/v1/closable?accountKey=k&code=2330']);
        expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'same-origin' });
        expect(fetchMock.mock.calls[0]![1].body).toBeUndefined();
    });

    it('POST：id 進路徑並編碼，本文只有 req', async () => {
        fetchMock.mockImplementation(async () => json(planView));
        const r = await condApi.pause('a/b', 7);
        expect(r).toEqual({ ok: true, value: planView });
        expect(fetchMock.mock.calls[0]![0]).toBe('/cond/v1/plans/a%2Fb/pause');
        expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string)).toEqual({ rev: 7 });
        expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ 'Content-Type': 'application/json' });
        await condApi.acknowledge('p1', 8);
        expect(fetchMock.mock.calls[1]![0]).toBe('/cond/v1/plans/p1/acknowledge');
        expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)).toEqual({ rev: 8 });
    });
});

describe('失敗分類', () => {
    it('引擎拒絕：帶 code、field、detail，並記住連上過引擎', async () => {
        fetchMock.mockResolvedValue(json({ error: { code: 'LIMIT_EXCEEDED', message: '超過上限', field: 'quantity', detail: { max: 10 } } }, 422));
        const f = await failureOf(condApi.pause('p1', 1));
        expect(f).toEqual({ kind: 'rejected', code: 'LIMIT_EXCEEDED', status: 422, message: '超過上限', field: 'quantity', detail: { max: 10 } });
        expect(engineSeen()).toBe(true);
    });

    it('FORBIDDEN（例如沒有設定 token）：不算連上引擎，入口不會因此出現', async () => {
        fetchMock.mockImplementation(async () => json({ error: { code: 'FORBIDDEN', message: '沒有權限' } }, 403));
        expect(await failureOf(condApi.status())).toMatchObject({ kind: 'rejected', code: 'FORBIDDEN' });
        expect(await failureOf(condApi.pauseAll('riskLocked'))).toMatchObject({ kind: 'rejected', code: 'FORBIDDEN' });
        expect(engineSeen()).toBe(false);
    });

    it('CONFIRM_BLOCKED：保留原因代碼', async () => {
        fetchMock.mockResolvedValue(json({ error: { code: 'CONFIRM_BLOCKED', message: '沒有送出', detail: { reason: 'positionOccupied' } } }, 422));
        expect(await failureOf(condApi.confirm('p1', 'd'))).toMatchObject({ kind: 'rejected', code: 'CONFIRM_BLOCKED', detail: { reason: 'positionOccupied' } });
    });

    it('每一個 API_ERRORS 都是「引擎拒絕」，不會變成連不到（含 404 與 503）', async () => {
        for (const [code, { http, text }] of Object.entries(API_ERRORS)) {
            fetchMock.mockResolvedValueOnce(json({ error: { code, message: '' } }, http));
            expect(await failureOf(condApi.cancel('p1', 1))).toMatchObject({ kind: 'rejected', code, message: text });
        }
    });

    it('不認得的錯誤碼：4xx 是拒絕（code null）；5xx 的寫入是結果不明', async () => {
        fetchMock.mockResolvedValueOnce(json({ error: { code: 'NEW_RULE', message: '新規則' } }, 422));
        expect(await failureOf(condApi.cancel('p1', 1))).toMatchObject({ kind: 'rejected', code: null, message: '新規則' });
        fetchMock.mockResolvedValueOnce(json({ error: { code: 'NEW_RULE', message: '新規則' } }, 500));
        expect(await failureOf(condApi.cancel('p1', 1))).toMatchObject({ kind: 'unknownOutcome' });
        fetchMock.mockResolvedValueOnce(json({ error: { code: 'toString', message: '' } }, 400));
        expect(await failureOf(condApi.cancel('p1', 1))).toMatchObject({ kind: 'rejected', code: null });
    });

    it('沒有部署引擎：404、405、回網頁都是 unreachable／notDeployed，寫入也不算結果不明', async () => {
        for (const res of [html(404), new Response('', { status: 404 }), html(405), html(200)]) {
            fetchMock.mockResolvedValueOnce(res);
            expect(await failureOf(condApi.pauseAll('riskLocked'))).toMatchObject({ kind: 'unreachable', cause: 'notDeployed' });
        }
        expect(engineSeen()).toBe(false);
    });

    it('502、503、504：讀取是連不到；寫入是結果不明', async () => {
        for (const status of [502, 503, 504]) {
            fetchMock.mockResolvedValueOnce(html(status));
            expect(await failureOf(condApi.status())).toEqual({ kind: 'unreachable', cause: 'gateway', status });
            fetchMock.mockResolvedValueOnce(html(status));
            expect(await failureOf(condApi.confirm('p1', 'd'))).toEqual({ kind: 'unknownOutcome', cause: 'gateway', status });
        }
        expect(engineSeen()).toBe(false);
    });

    it('被網站擋下（401、403 不是引擎格式）：確定沒有執行', async () => {
        fetchMock.mockResolvedValueOnce(html(403));
        const f = await failureOf(condApi.arm('d', 'x', []));
        expect(f).toEqual({ kind: 'unreachable', cause: 'blocked', status: 403 });
        expect(condFailureText(f)).toContain('403');
    });

    it('2xx 但缺欄位：不交給畫面；寫入視為結果不明', async () => {
        fetchMock.mockResolvedValueOnce(json({ hello: 1 }));
        expect(await failureOf(condApi.status())).toMatchObject({ kind: 'unreachable', cause: 'badResponse' });
        fetchMock.mockResolvedValueOnce(json({ ok: true }));
        expect(await failureOf(condApi.cancel('p1', 1))).toMatchObject({ kind: 'unknownOutcome', cause: 'badResponse' });
    });

    it('網路中斷：寫入結果不明，只送一次；drafts、confirm-offer、leases 是連不到', async () => {
        fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
        expect(await failureOf(condApi.confirm('p1', 'd'))).toMatchObject({ kind: 'unknownOutcome', cause: 'network' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(await failureOf(condApi.confirmOffer('p1', 1))).toMatchObject({ kind: 'unreachable' });
        expect(await failureOf(condApi.createDraft({ requestId: 'r', plans: [], group: 'none', replaces: null }))).toMatchObject({ kind: 'unreachable' });
        expect(await failureOf(condApi.lease({ clientId: 'c', label: 'l', locked: false, entryBlocked: false, exits: null }))).toMatchObject({ kind: 'unreachable' });
    });

    it('離線：不送出，確定沒有執行', async () => {
        vi.stubGlobal('navigator', { onLine: false });
        expect(await failureOf(condApi.confirm('p1', 'd'))).toEqual({ kind: 'unreachable', cause: 'offline', status: null });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('逾時（含讀本文時卡住）：寫入結果不明；呼叫端取消與逾時分開', async () => {
        vi.useFakeTimers();
        fetchMock.mockImplementation((_p, init) => new Promise((_res, rej) => { init.signal!.addEventListener('abort', () => rej(new Error('aborted'))); }));
        const p = failureOf(condApi.confirm('p1', 'd'));
        await vi.advanceTimersByTimeAsync(COND_WRITE_TIMEOUT_MS);
        expect(await p).toMatchObject({ kind: 'unknownOutcome', cause: 'timeout' });
        const abort = new AbortController();
        const q = failureOf(condApi.status({ signal: abort.signal }));
        abort.abort();
        expect(await q).toMatchObject({ kind: 'unreachable', cause: 'aborted' });
    });
});

it('說明文字：結果不明要提醒不要重複送出', () => {
    expect(condFailureText({ kind: 'unknownOutcome', cause: 'timeout', status: null })).toContain('不要重複送出');
    expect(condFailureText({ kind: 'unreachable', cause: 'gateway', status: 502 })).toBe('無法連線條件單伺服器，目前狀態未知');
});
