// @vitest-environment node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiRequest, ApiResponse, ApiRoute, PlanInput, PlanView, WarningCode } from '../core/model';
import { SECRETS } from '../testing/fake-sidecar';
import { core } from '../core/index';
import { ACCOUNT_KEY, priceInput, Rig, TOKEN, type Reply, type RigOptions } from '../testing/rig';
import { GUARDED, ROUTES } from './http-api';

let rig: Rig;
const start = async (options: RigOptions = {}) => {
    rig = await Rig.create(options);
    rig.hold('2330', 5_000);
    await rig.boot();
    await rig.serve();
};
afterEach(async () => {
    // 第一個案例不需要引擎
    if (!(rig as Rig | undefined)) return;
    // 每個案例都檢查：回應、日誌與狀態檔不含帳號與個資
    const files = fs.readdirSync(rig.stateDir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'));
    const written = [...rig.responses, ...rig.logs, ...files].join('\n');
    await rig.close();
    for (const secret of [...SECRETS, TOKEN]) expect(written).not.toContain(secret);
});

const HEX = 'a'.repeat(64);
const CLIENT = `desktop-${'0'.repeat(32)}`;
const MOBILE = `mobile-${'1'.repeat(32)}`;
const input = (over: Partial<Parameters<typeof priceInput>[0]> = {}): PlanInput => priceInput({ accountKey: ACCOUNT_KEY, ...over });
/** 限價單一定會有的提醒 */
const ACK: WarningCode[] = ['limitMayNotFill'];
/** 每個 POST 路徑的合法內容 */
const BODIES: Partial<Record<ApiRoute, unknown>> = {
    'POST /cond/v1/drafts': { requestId: 'r1', plans: [input()], group: 'none', replaces: null },
    'POST /cond/v1/drafts/:id/arm': { digest: HEX, acknowledged: [] },
    'POST /cond/v1/plans/:id/pause': { rev: 1 },
    'POST /cond/v1/plans/:id/resume': { rev: 1, acknowledged: [] },
    'POST /cond/v1/plans/:id/cancel': { rev: 1 },
    'POST /cond/v1/plans/:id/confirm-offer': { rev: 1 },
    'POST /cond/v1/plans/:id/confirm': { confirmDigest: HEX },
    'POST /cond/v1/plans/:id/resolve': { intentKey: 'x#1#1', decision: { result: 'notSent' } },
    'POST /cond/v1/plans/:id/cancel-order': { intentKey: 'x#1#1' },
    'POST /cond/v1/plans/:id/acknowledge': { rev: 1 },
    'POST /cond/v1/pause-all': { reason: 'userPaused' },
    'POST /cond/v1/resume-all': { rev: 0 },
    'POST /cond/v1/leases': { clientId: CLIENT, label: '桌面', locked: false, entryBlocked: false, exits: null },
    'POST /cond/v1/browsers/:id/dismiss': {},
};
const routes = [...ROUTES];
const posts = routes.filter(r => r.startsWith('POST'));
const guardedRoutes = routes.filter(r => GUARDED.has(r));
const code = (r: Reply) => [r.status, r.json.error?.code, r.json.error?.field].filter(v => v !== undefined);

async function hit(route: ApiRoute, options: { id?: string; headers?: Record<string, string>; body?: unknown; query?: string } = {}): Promise<Reply> {
    const [method, target] = route.split(' ') as [string, string];
    const query = options.query ?? (route === 'GET /cond/v1/closable' ? `?accountKey=${ACCOUNT_KEY}&code=2330` : '');
    return rig.call(method, target.replace(':id', options.id ?? 'x') + query, {
        headers: options.headers, body: method === 'POST' ? options.body ?? BODIES[route] : undefined,
    });
}
const ok = async <R extends ApiRoute>(route: R, id: string, body?: ApiRequest<R>): Promise<ApiResponse<R>> => {
    const r = await hit(route, { id, body });
    expect(r.text.slice(0, 200) && r.status, r.text.slice(0, 200)).toBe(200);
    return r.json as unknown as ApiResponse<R>;
};
let requests = 0;
const draft = (plan = input(), replaces: string | null = null) =>
    ok('POST /cond/v1/drafts', '', { requestId: `q${++requests}`, plans: [plan], group: 'none', replaces });
const arm = async (plan = input()): Promise<PlanView> => {
    const d = await draft(plan);
    const { planIds } = await ok('POST /cond/v1/drafts/:id/arm', d.draftId, { digest: d.digest, acknowledged: d.previews.flatMap(p => p.warnings) });
    await rig.until(() => rig.sidecar.subscriptions.has(`${plan.contract.code}|Tick`));
    await rig.clock.advance(1_000);
    return ok('GET /cond/v1/plans/:id', planIds[0]!);
};
const rev = (id: string) => rig.plan(id).rev;

it('路徑表與介面完全一致', () => {
    expect(posts.sort()).toEqual(Object.keys(BODIES).sort());
});

describe('存取控制', () => {
    it('每條路徑都檢查 token、Host 與跨站；沒過時不讀內容也不動作', async () => {
        await start();
        for (const route of routes) {
            for (const headers of [
                { 'X-Cond-Engine-Token': '' }, { 'X-Cond-Engine-Token': 'wrong' }, { Host: 'evil.example' }, { Host: 'localhost.evil.example' },
                { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'http://evil.example' }, { Origin: 'null' }, { Origin: 'http://localhost:9999' },
            ] as Record<string, string>[]) {
                expect(code(await hit(route, { headers })), `${route} ${JSON.stringify(headers)}`).toEqual([403, 'FORBIDDEN']);
            }
            expect((await hit(route, { headers: { Origin: 'http://localhost:8080', 'Sec-Fetch-Site': 'same-origin' } })).status, route).not.toBe(403);
        }
    });

    it('每個 POST 都要求 JSON、大小上限與已知欄位', async () => {
        await start();
        for (const route of posts) {
            const target = route.split(' ')[1]!.replace(':id', 'x');
            const body = BODIES[route] as object;
            expect(code(await rig.call('POST', target, { body, headers: { 'Content-Type': 'text/plain' } })), route).toEqual([400, 'INVALID_INPUT', 'Content-Type']);
            expect(code(await rig.call('POST', target, { raw: '{' })), route).toEqual([400, 'INVALID_INPUT', 'body']);
            expect(code(await rig.call('POST', target, { raw: '[]' })), route).toEqual([400, 'INVALID_INPUT', 'body']);
            expect(code(await rig.call('POST', target, { body: { ...body, extra: 1 } })), route).toEqual([400, 'INVALID_INPUT', 'extra']);
            expect(code(await rig.call('POST', target, { raw: `"${'x'.repeat(65 * 1024)}"` })), route).toEqual([400, 'INVALID_INPUT', 'Content-Length']);
        }
    });

    it('沒有設定 token：全部拒絕，但健康檢查可用', async () => {
        await start({ env: { COND_ENGINE_TOKEN: undefined } });
        expect(code(await hit('GET /cond/v1/status'))).toEqual([403, 'FORBIDDEN']);
        expect(await rig.call('GET', '/cond/healthz', { headers: { 'X-Cond-Engine-Token': '', Host: '127.0.0.1:8091' } })).toMatchObject({ status: 200, json: { ok: true, ready: true, safeMode: false } });
    });

    it('沒有的路徑與方法', async () => {
        await start();
        expect(code(await rig.call('GET', '/cond/v1/nothing'))).toEqual([404, 'NOT_FOUND']);
        expect(code(await rig.call('GET', '/api/v1/order/trades'))).toEqual([404, 'NOT_FOUND']);
        expect(code(await rig.call('DELETE', '/cond/v1/status'))).toEqual([400, 'INVALID_INPUT', 'method']);
        expect(code(await rig.call('GET', '/cond/v1/plans?rev=1&rev=2'))).toEqual([400, 'INVALID_INPUT', 'rev']);
        expect(code(await rig.call('GET', '/cond/v1/plans/__proto__'))).toEqual([404, 'NOT_FOUND']);
        expect(code(await rig.call('GET', '/cond/v1/plans/%E0%A4%A'))).toEqual([404, 'NOT_FOUND']);
    });

    it('自訂網域與萬用字元', async () => {
        await start({ env: { WEB_SERVER_NAMES: 'pc.example *.lan.example' } });
        for (const [host, status] of [['pc.example', 200], ['a.lan.example:8080', 200], ['lan.example', 403], ['x.pc.example', 403], ['bad host', 403]] as const) {
            expect((await hit('GET /cond/v1/status', { headers: { Host: host } })).status, host).toBe(status);
        }
    });

    it('網站開放給其他裝置又沒有密碼：只能查看、暫停與取消', async () => {
        await start({ env: { WEB_BIND: '0.0.0.0', WEB_BASIC_AUTH: 'off' } });
        expect(guardedRoutes.sort()).toEqual([
            'POST /cond/v1/browsers/:id/dismiss', 'POST /cond/v1/drafts/:id/arm', 'POST /cond/v1/plans/:id/confirm',
            'POST /cond/v1/plans/:id/resolve', 'POST /cond/v1/plans/:id/resume', 'POST /cond/v1/resume-all',
        ]);
        for (const route of guardedRoutes) expect(code(await hit(route)), route).toEqual([403, 'EXPOSURE_BLOCKED']);
        expect((await hit('POST /cond/v1/pause-all')).status).toBe(200);
        expect((await ok('GET /cond/v1/status', '')).exposure).toEqual({ bind: 'network', basicAuth: false, serverNames: false, writable: false });
    });

    it('開放但有密碼：可以操作', async () => {
        await start({ env: { WEB_BIND: '0.0.0.0', WEB_BASIC_AUTH: 'Private' } });
        expect((await arm()).plan.status).toBe('armed');
    });
});

describe('草稿與啟用', () => {
    it('同一個 requestId 回同一份草稿；內容不同則拒絕', async () => {
        await start();
        const body = { requestId: 'same', plans: [input()], group: 'none' as const, replaces: null };
        const [a, b] = await Promise.all([ok('POST /cond/v1/drafts', '', body), ok('POST /cond/v1/drafts', '', body)]);
        expect(b).toEqual(a);
        expect(code(await hit('POST /cond/v1/drafts', { body: { ...body, plans: [input({ price: 960 })] } }))).toEqual([400, 'INVALID_INPUT', 'requestId']);
    });

    it('重複啟用只建立一次', async () => {
        await start();
        const d = await draft();
        const body = { digest: d.digest, acknowledged: ACK };
        const [a, b] = await Promise.all([ok('POST /cond/v1/drafts/:id/arm', d.draftId, body), ok('POST /cond/v1/drafts/:id/arm', d.draftId, body)]);
        expect(b.planIds).toEqual(a.planIds);
        expect((await ok('GET /cond/v1/plans', '')).plans).toHaveLength(1);
    });

    it('digest 不符、過期與不存在', async () => {
        await start();
        const d = await draft();
        expect(code(await hit('POST /cond/v1/drafts/:id/arm', { id: d.draftId }))).toEqual([409, 'DIGEST_MISMATCH']);
        expect(code(await hit('POST /cond/v1/drafts/:id/arm', { id: 'none' }))).toEqual([410, 'DRAFT_EXPIRED']);
        await rig.clock.advance(d.expiresAt - rig.clock.now() + 1);
        expect(code(await hit('POST /cond/v1/drafts/:id/arm', { id: d.draftId, body: { digest: d.digest, acknowledged: [] } }))).toEqual([410, 'DRAFT_EXPIRED']);
        expect(rig.engine.host.engine.plans).toEqual({});
    });

    it('警告要逐項勾選；預覽後才出現的警告要重新確認', async () => {
        await start();
        const now = await draft(input({ price: 1_050 }));
        expect(now.previews[0]!.warnings).toEqual(['alreadyTrue', 'limitMayNotFill']);
        const send = (d: typeof now) => hit('POST /cond/v1/drafts/:id/arm', { id: d.draftId, body: { digest: d.digest, acknowledged: ACK } });
        const missing = await send(now);
        expect(code(missing)).toEqual([400, 'INVALID_INPUT', 'acknowledged']);
        expect(missing.json.error).toMatchObject({ detail: { warning: 'alreadyTrue' } });
        const later = await draft(input({ price: 950 }));
        rig.sidecar.stocks.get('2330')!.last = 940;
        await rig.clock.advance(3_000);
        expect(code(await send(later))).toEqual([409, 'DIGEST_MISMATCH']);
    });

    it.each<[string, () => unknown, (string | number)[]]>([
        ['處置股', () => { rig.sidecar.stock('6789', 1_000, { disposition: 5 }); return input({ code: '6789' }); }, [422, 'FEATURE_NOT_ENABLED', 'plans[0].contract.code']],
        ['一張不是 1,000 股', () => { rig.sidecar.stock('8201', 1_000, { unit: 100 }); return input({ code: '8201' }); }, [422, 'FEATURE_NOT_ENABLED', 'plans[0].contract.code']],
        ['帳戶不存在', () => input({ accountKey: 'f'.repeat(32) }), [400, 'INVALID_INPUT', 'plans[0].accountKey']],
        ['商品不存在', () => input({ code: '9999' }), [400, 'INVALID_INPUT', 'plans[0].contract.code']],
        ['超過張數上限', () => input({ quantity: 1_000 }), [422, 'LIMIT_EXCEEDED', 'plans[0].action.quantity']],
        ['數量不是整數', () => ({ ...input(), action: { ...input().action, quantity: 1.5 } }), [400, 'INVALID_INPUT', 'plans[0].action.quantity']],
        ['巢狀的未知欄位', () => ({ ...input(), action: { ...input().action, note: 'x' } }), [400, 'INVALID_INPUT', 'plans[0].action.note']],
        ['不認得的條件', () => ({ ...input(), rule: { all: [{ ...input().rule.all[0], kind: 'magic' }] } }), [400, 'INVALID_INPUT', 'plans[0].rule.all[0].kind']],
        ['沒有條件', () => ({ ...input(), rule: { all: [] } }), [400, 'INVALID_INPUT', 'plans[0].rule.all']],
        ['備註過長', () => ({ ...input(), note: 'x'.repeat(201) }), [400, 'INVALID_INPUT', 'plans[0].note']],
    ])('%s', async (_n, plan, expected) => {
        await start();
        expect(code(await hit('POST /cond/v1/drafts', { body: { requestId: 'r', plans: [plan()], group: 'none', replaces: null } }))).toEqual(expected);
    });

    it('名稱與交易所以 sidecar 為準', async () => {
        await start();
        const plan = input();
        const d = await draft({ ...plan, contract: { ...plan.contract, name: '假名稱', exchange: 'OTC' } });
        expect(d.previews[0]!.plan.contract).toMatchObject({ name: '股票2330', exchange: 'TSE' });
    });

    it('正式環境：拒絕建立', async () => {
        await start();
        rig.sidecar.simulation = false;
        await rig.clock.advance(5_000);
        expect(code(await hit('POST /cond/v1/drafts'))).toEqual([403, 'PRODUCTION_DISABLED']);
        expect((await ok('GET /cond/v1/status', '')).env).toBe('production');
    });
});

describe('查詢', () => {
    it('狀態與條件清單；有監看中的條件時 rev 相同也回完整內容', async () => {
        await start();
        expect(await ok('GET /cond/v1/plans', '')).toMatchObject({ plans: [] });
        const empty = await hit('GET /cond/v1/plans', { query: `?rev=${rig.engine.host.rev}` });
        expect(empty.json).toEqual({ rev: rig.engine.host.rev, plans: null });
        const { plan } = await arm();
        const status = await ok('GET /cond/v1/status', '');
        expect(status).toMatchObject({
            send: 'simulation', env: 'simulation', instanceId: 'inst-1', safeMode: false, webReachable: true, attention: 0, unprotected: [],
            accounts: [{ account: { key: ACCOUNT_KEY, broker: 'sinopac', mask: '567' } }], usage: { activePlans: 1, watchedSymbols: 1 },
        });
        await rig.trade('2330', 995);
        const again = await hit('GET /cond/v1/plans', { query: `?rev=${status.rev}` });
        expect(again.json).toMatchObject({ rev: status.rev, plans: [{ plan: { id: plan.id }, leaves: [{ observed: 995 }] }] });
        await ok('POST /cond/v1/plans/:id/cancel', plan.id, { rev: rev(plan.id) });
        expect((await hit('GET /cond/v1/plans', { query: `?rev=${rig.engine.host.rev}` })).json.plans).toBeNull();
    });

    it('歷程依序號往後讀', async () => {
        await start();
        const { plan } = await arm();
        await ok('POST /cond/v1/plans/:id/pause', plan.id, { rev: rev(plan.id) });
        const first = (await hit('GET /cond/v1/events')).json as unknown as ApiResponse<'GET /cond/v1/events'>;
        expect(first.events.at(-1)).toMatchObject({ planId: plan.id, reason: 'userPaused' });
        expect((await hit('GET /cond/v1/events', { query: `?after=${first.next}` })).json).toEqual({ events: [], next: first.next });
        expect(code(await hit('GET /cond/v1/events', { query: '?after=-1' }))).toEqual([400, 'INVALID_INPUT', 'after']);
    });

    it('可賣數量；讀不到時回 null，不用舊數字', async () => {
        await start();
        expect((await hit('GET /cond/v1/closable')).json).toMatchObject({ held: 5_000, available: 5_000 });
        // 剛讀過的會沿用
        await rig.clock.advance(2_000);
        const release = rig.sidecar.hold('/api/v1/portfolio/position_unit');
        const pending = hit('GET /cond/v1/closable');
        await rig.until(() => rig.sidecar.held > 0);
        await rig.clock.advance(15_000);
        expect((await pending).json).toMatchObject({ held: null, available: null });
        release();
        expect(code(await hit('GET /cond/v1/closable', { query: `?accountKey=${'e'.repeat(32)}&code=2330` }))).toEqual([404, 'NOT_FOUND', 'accountKey']);
    });
});

describe('操作', () => {
    it('暫停、恢復、取消；rev 不符拒絕', async () => {
        await start();
        const { plan } = await arm();
        expect(code(await hit('POST /cond/v1/plans/:id/pause', { id: plan.id, body: { rev: 99 } }))).toEqual([409, 'REV_CONFLICT']);
        expect((await ok('POST /cond/v1/plans/:id/pause', plan.id, { rev: rev(plan.id) })).plan.status).toBe('paused');
        expect((await ok('POST /cond/v1/plans/:id/resume', plan.id, { rev: rev(plan.id), acknowledged: [] })).plan.status).toBe('armed');
        expect((await ok('POST /cond/v1/plans/:id/cancel', plan.id, { rev: rev(plan.id) })).plan.status).toBe('cancelled');
        expect(code(await hit('POST /cond/v1/plans/:id/pause', { id: plan.id, body: { rev: rev(plan.id) } }))).toEqual([409, 'BAD_STATE']);
    });

    it('排隊中取消：攔下，不送出；已開始送出則回 ALREADY_DISPATCHED', async () => {
        await start({ sendDelayMs: 60_000 });
        const { plan } = await arm();
        await rig.trade('2330', 940);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('prepared');
        await ok('POST /cond/v1/plans/:id/cancel', plan.id, { rev: rev(plan.id) });
        await rig.clock.advance(61_000);
        expect(rig.sidecar.placed).toHaveLength(0);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('notSent');

        rig.sidecar.stock('2330', 1_000);
        const second = (await arm()).plan;
        const release = rig.sidecar.hold('/api/v1/order/place_order');
        await rig.trade('2330', 930);
        expect(rig.intents(second.id)[0]!.dispatch).toBe('dispatchStarted');
        expect(code(await hit('POST /cond/v1/plans/:id/cancel', { id: second.id, body: { rev: rev(second.id) } }))).toEqual([409, 'ALREADY_DISPATCHED']);
        expect(await ok('POST /cond/v1/pause-all', '', { reason: 'userPaused' })).toMatchObject({ alreadyDispatched: [second.id] });
        release();
    });

    it('全部暫停與恢復：恢復要最新的 rev', async () => {
        await start();
        const { plan } = await arm();
        const paused = await ok('POST /cond/v1/pause-all', '', { reason: 'riskLocked' });
        expect(paused).toMatchObject({ paused: 1, alreadyDispatched: [] });
        expect(rig.plan(plan.id).status).toBe('paused');
        expect(code(await hit('POST /cond/v1/plans/:id/resume', { id: plan.id, body: { rev: rev(plan.id), acknowledged: [] } }))).toEqual([409, 'BAD_STATE']);
        expect(code(await hit('POST /cond/v1/resume-all', { body: { rev: paused.rev - 1 } }))).toEqual([409, 'REV_CONFLICT']);
        expect(code(await hit('POST /cond/v1/resume-all', { body: { rev: paused.rev + 99 } }))).toEqual([409, 'REV_CONFLICT']);
        // 其他頁面定時回報也會增加 rev，但沒有改變條件單，不可擋下恢復
        await ok('POST /cond/v1/leases', '', { clientId: CLIENT, label: '頁面', locked: false, entryBlocked: false, exits: null });
        expect((await ok('GET /cond/v1/status', '')).rev).toBeGreaterThan(paused.rev);
        expect(await ok('POST /cond/v1/resume-all', '', { rev: paused.rev })).toMatchObject({ resumed: 1 });
    });

    it('確認報價：一次性、30 秒有效，確認後送出一次', async () => {
        await start();
        const { plan } = await arm(input({ onFire: 'ask' }));
        expect(code(await hit('POST /cond/v1/plans/:id/confirm-offer', { id: plan.id, body: { rev: rev(plan.id) } }))).toEqual([409, 'BAD_STATE']);
        await rig.trade('2330', 940);
        expect(rig.plan(plan.id).status).toBe('needsConfirm');
        const expired = await ok('POST /cond/v1/plans/:id/confirm-offer', plan.id, { rev: rev(plan.id) });
        await rig.clock.advance(30_001);
        const confirm = (digest: string) => hit('POST /cond/v1/plans/:id/confirm', { id: plan.id, body: { confirmDigest: digest } });
        expect(code(await confirm(expired.confirmDigest))).toEqual([409, 'CONFIRM_EXPIRED']);
        const replaced = await ok('POST /cond/v1/plans/:id/confirm-offer', plan.id, { rev: rev(plan.id) });
        const offer = await ok('POST /cond/v1/plans/:id/confirm-offer', plan.id, { rev: rev(plan.id) });
        expect(code(await confirm(replaced.confirmDigest))).toEqual([409, 'CONFIRM_EXPIRED']);
        const first = confirm(offer.confirmDigest);
        const second = confirm(offer.confirmDigest);
        await rig.until(() => rig.sidecar.placed.length === 1);
        await rig.clock.advance(1_000);
        expect([(await first).status, (await second).status].sort()).toEqual([200, 409]);
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('結果不明：由使用者選擇找到的委託或沒有送出', async () => {
        await start();
        const { plan } = await arm();
        rig.sidecar.place = 'closeButPlaced';
        // 標記遺失：無法自動接回
        rig.sidecar.onRequest = target => { if (target === '/api/v1/order/trades') for (const t of rig.sidecar.trades) Object.assign(t.order, { custom_field: '' }); };
        await rig.trade('2330', 940);
        await rig.clock.advance(20_000);
        const intentKey = rig.intents(plan.id)[0]!.key;
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('unknown');
        const detail = await ok('GET /cond/v1/plans/:id', plan.id);
        expect(detail.candidates).toHaveLength(1);
        expect((await ok('GET /cond/v1/status', '')).attention).toBe(1);
        const resolve = (body: unknown) => hit('POST /cond/v1/plans/:id/resolve', { id: plan.id, body });
        expect(code(await resolve({ intentKey, decision: { result: 'found', tradeId: 'other' } }))).toEqual([400, 'INVALID_INPUT', 'decision.tradeId']);
        expect(code(await resolve({ intentKey: 'other#1#1', decision: { result: 'notSent' } }))).toEqual([404, 'NOT_FOUND', 'intentKey']);
        expect((await resolve({ intentKey, decision: { result: 'found', tradeId: detail.candidates[0]!.ref.tradeId } })).status).toBe(200);
        expect(rig.intents(plan.id)[0]!.dispatch).toBe('accepted');
        expect(code(await resolve({ intentKey, decision: { result: 'notSent' } }))).toEqual([409, 'BAD_STATE']);
        expect(rig.sidecar.placed).toHaveLength(1);
    });

    it('刪單：只送一次；影子模式不送', async () => {
        await start();
        const { plan } = await arm();
        await rig.trade('2330', 940);
        await rig.clock.advance(1_000);
        const intentKey = rig.intents(plan.id)[0]!.key;
        await ok('POST /cond/v1/plans/:id/cancel-order', plan.id, { intentKey });
        await hit('POST /cond/v1/plans/:id/cancel-order', { id: plan.id, body: { intentKey } });
        await rig.clock.advance(35_000);
        expect(rig.sidecar.cancels).toEqual([rig.sidecar.placed[0]!.id]);
        expect(rig.plan(plan.id).status).toBe('done');
        expect(Object.values(rig.engine.host.engine.cancels).map(c => c.status)).toEqual(['confirmed']);
        Object.assign(rig.engine.config, { send: 'off' });
        expect(code(await hit('POST /cond/v1/plans/:id/cancel-order', { id: plan.id, body: { intentKey } }))).toEqual([403, 'SEND_DISABLED']);
    });

    it('安全模式：可以查看，不能修改', async () => {
        await start();
        await arm();
        rig.engine.host.enterSafeMode('writeFailed');
        for (const route of posts) expect(route.endsWith('/leases') ? [200] : [503, 400, 404], route).toContain((await hit(route)).status);
        expect(code(await hit('POST /cond/v1/pause-all'))).toEqual([503, 'SAFE_MODE']);
        expect((await ok('GET /cond/v1/status', '')).safeMode).toBe(true);
        expect((await ok('GET /cond/v1/plans', '')).plans).toHaveLength(1);
        expect((await rig.call('GET', '/cond/healthz')).json).toMatchObject({ ok: true, ready: false, safeMode: true });
    });

    it('未預期的錯誤：回 500 且不是已知代碼，瀏覽器才會當成結果不明', async () => {
        await start({ core: { ...core, unprotected: () => { throw new Error('1234567 內部訊息'); } } as typeof core });
        await ok('POST /cond/v1/pause-all', '', { reason: 'userPaused' });
        const r = await hit('GET /cond/v1/status');
        expect(code(r)).toEqual([500, 'INTERNAL']);
        expect(r.text).not.toContain('內部訊息');
    });
});

describe('瀏覽器回報', () => {
    const lease = (clientId: string, exits: ApiRequest<'POST /cond/v1/leases'>['exits']) =>
        ok('POST /cond/v1/leases', '', { clientId, label: '頁面', locked: false, entryBlocked: false, exits });
    const trigger = { id: 't1', source: 'trigger' as const, env: 'simulation' as const, accountKey: ACCOUNT_KEY, code: '2330', side: 'Sell' as const, lot: null, cond: null };

    it('桌面有同一部位的停損：條件暫停；手機回 null 不清掉桌面的摘要', async () => {
        await start();
        const { plan } = await arm();
        const first = await lease(CLIENT, [trigger]);
        expect(first).toMatchObject({ conflicts: [plan.id], watched: [{ code: '2330' }], engineExits: [] });
        await lease(MOBILE, null);
        const { browsers } = await ok('GET /cond/v1/status', '');
        expect(browsers.find(b => b.clientId === CLIENT)?.exits).toHaveLength(1);
        expect(browsers.find(b => b.clientId === MOBILE)?.exits).toBeNull();
        await ok('POST /cond/v1/browsers/:id/dismiss', CLIENT, {});
        expect((await ok('GET /cond/v1/status', '')).browsers.map(b => b.clientId)).toEqual([MOBILE]);
        expect(code(await hit('POST /cond/v1/browsers/:id/dismiss', { id: CLIENT }))).toEqual([404, 'NOT_FOUND']);
    });

    it('clientId 格式與數量上限；有停損停利的不自動清掉', async () => {
        await start();
        for (const clientId of ['x', 'desktop-1', `tablet-${'0'.repeat(32)}`, `desktop-${'G'.repeat(32)}`]) {
            expect(code(await hit('POST /cond/v1/leases', { body: { clientId, label: '', locked: false, entryBlocked: false, exits: null } }))).toEqual([400, 'INVALID_INPUT', 'clientId']);
        }
        const name = (i: number) => `mobile-${i.toString(16).padStart(32, '0')}`;
        await lease(CLIENT, [trigger]);
        for (let i = 0; i < 49; i++) await lease(name(i), null);
        expect(code(await hit('POST /cond/v1/leases', { body: { clientId: name(99), label: '', locked: false, entryBlocked: false, exits: null } }))).toEqual([422, 'LIMIT_EXCEEDED']);
        await rig.clock.advance(120_000);
        await lease(name(99), null);
        expect(Object.keys(rig.engine.host.engine.browsers)).toHaveLength(50);
        expect(rig.engine.host.engine.browsers[CLIENT]?.exits).toHaveLength(1);
    });
});

describe('退訂攔截', () => {
    const unsubscribe = (body: object, headers: Record<string, string> = {}) =>
        rig.call('POST', '/api/v1/stream/unsubscribe', { body, headers: { Host: '127.0.0.1', ...headers } });

    it('監看中的不轉送，其他原樣轉送', async () => {
        await start();
        await arm();
        const kept = await unsubscribe({ security_type: 'STK', exchange: 'TSE', code: '2330', quote_type: 'Tick' });
        // 與 sidecar 自己的回應完全相同
        const reply = (code: string) => ({
            success: true, message: 'Unsubscription successful',
            subscription: { security_type: 'STK', exchange: 'TSE', code, target_code: null, quote_type: 'Tick', intraday_odd: false },
        });
        expect([kept.status, kept.json]).toEqual([200, reply('2330')]);
        expect(rig.sidecar.count('/api/v1/stream/unsubscribe')).toBe(0);
        expect(rig.sidecar.subscriptions.has('2330|Tick')).toBe(true);
        const passed = await unsubscribe({ security_type: 'STK', exchange: 'TSE', code: '2454', quote_type: 'Tick', intraday_odd: false });
        expect([passed.status, passed.json]).toEqual([200, reply('2454')]);
        expect(rig.sidecar.requests.at(-1)).toMatchObject({ path: '/api/v1/stream/unsubscribe', body: { security_type: 'STK', exchange: 'TSE', code: '2454', quote_type: 'Tick', intraday_odd: false } });
        await unsubscribe({ code: '2330', quote_type: 'Tick', intraday_odd: true });
        expect(rig.sidecar.count('/api/v1/stream/unsubscribe')).toBe(2);
    });

    it('沒有 token、跨站與非 JSON 拒絕；sidecar 連不上回 502', async () => {
        await start();
        expect((await unsubscribe({ code: '1' }, { 'X-Cond-Engine-Token': '' })).status).toBe(502);
        expect(code(await unsubscribe({ code: '1' }, { Origin: 'http://evil.example' }))).toEqual([403, 'FORBIDDEN']);
        expect(code(await unsubscribe({ code: '1' }, { 'Content-Type': 'text/plain' }))).toEqual([400, 'INVALID_INPUT', 'Content-Type']);
        await rig.sidecar.close();
        expect((await unsubscribe({ code: '1' })).status).toBe(502);
    });
});

it('宣稱很短、實際很長的內容（chunked）也會被擋下', async () => {
    await start();
    const { port } = (rig.api as unknown as { server: net.Server }).server.address() as net.AddressInfo;
    const answer = await new Promise<string>(resolve => {
        const socket = net.connect(port, '127.0.0.1');
        let text = '';
        socket.on('data', d => { text += d.toString(); });
        socket.on('close', () => resolve(text));
        socket.on('error', () => undefined);
        socket.write(`POST /cond/v1/pause-all HTTP/1.1\r\nHost: localhost\r\nX-Cond-Engine-Token: ${TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const chunk = 'x'.repeat(16 * 1024);
        for (let i = 0; i < 6; i++) socket.write(`4000\r\n${chunk}\r\n`);
    });
    expect(answer).toContain('400 Bad Request');
    expect(rig.engine.host.engine.pausedAll.on).toBe(false);
});
