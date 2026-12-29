// src/cond/server/service.ts — fork：API 的動作。先檢查、再同步交給核心，最後讀回結果。
//
// 核心的 step() 沒有錯誤回傳，所以「狀態不允許」在這裡判斷；await 之後一律重新檢查。

import { createHash, randomUUID } from 'node:crypto';
import type { DraftContext } from '../core/contract';
import {
    CONFIRM_TTL_MS, DRAFT_TTL_MS, FIRST_BATCH_FEATURES, FIRST_BATCH_SCOPE, LEASE_TTL_MS, REASONS, SCHEMA_VERSION,
    type ApiRequest, type ApiResponse, type ConfirmOffer, type ContractRef, type EngineStatus, type Plan, type PlanInput, type PlanView,
    type PositionKey, type SendIntent, type WarningCode,
} from '../core/model';
import { ApiFailure } from './api-error';
import { taipei } from './clock';
import { exposureWritable } from './config';
import { LIVE_PLAN, positionOf, type Engine } from './engine';
import { SidecarHttpError, type StockInfo } from './sidecar-client';

type DraftResponse = ApiResponse<'POST /cond/v1/drafts'>;
interface Draft {
    response: DraftResponse;
    input: ApiRequest<'POST /cond/v1/drafts'>;
    plans: Plan[];
    armed: string[] | null;
}

const EVENTS_PAGE = 200;
const MAX_DRAFTS = 50;
const MAX_BROWSERS = 50;
const DAY_MS = 86_400_000;
/** 最慢的讀取約 5 秒；小於 client/api.ts 的寫入逾時 */
const CONFIRM_WAIT_MS = 8_000;
const IDS_PER_DRAFT = 40;

/** 與 client/risk-lease.ts 產生的格式相同 */
const CLIENT_ID = /^(desktop|mobile)-[0-9a-f]{32}$/;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** 已交給券商、來不及攔下的委託 */
const beyondRecall = (i: SendIntent): boolean =>
    i.dispatch === 'dispatchStarted' || i.dispatch === 'unknown' || (i.dispatch === 'accepted' && !i.progress.terminal);

export class Service {
    private readonly drafts = new Map<string, Draft>();
    /** requestId → 內容雜湊與進行中或已完成的草稿 */
    private readonly requests = new Map<string, { hash: string; draft: Promise<Draft>; at: number }>();
    private readonly offers = new Map<string, ConfirmOffer>();

    constructor(private readonly engine: Engine) {}

    // ───────── 共用檢查 ─────────

    private get state() { return this.engine.host.engine; }
    private get now(): number { return this.engine.clock.now(); }

    writable(): void {
        if (!this.engine.host.writable) throw new ApiFailure('SAFE_MODE');
    }

    exposed(): void {
        if (!exposureWritable(this.engine.config.exposure)) throw new ApiFailure('EXPOSURE_BLOCKED');
    }

    private environment(): void {
        const { engine } = this;
        if (engine.env === 'production') throw new ApiFailure('PRODUCTION_DISABLED');
        if (engine.env === null || !engine.instanceId || !engine.ready) throw new ApiFailure('FEED_UNAVAILABLE');
    }

    private plan(id: string): Plan {
        const plan = Object.hasOwn(this.state.plans, id) ? this.state.plans[id] : undefined;
        if (!plan) throw new ApiFailure('NOT_FOUND');
        return plan;
    }

    private planAt(id: string, rev: number): Plan {
        const plan = this.plan(id);
        if (plan.rev !== rev) throw new ApiFailure('REV_CONFLICT', undefined, undefined, { rev: plan.rev });
        return plan;
    }

    private intents(planId: string): SendIntent[] {
        return Object.values(this.state.intents).filter(i => i.planId === planId);
    }

    private intent(planId: string, intentKey: string): SendIntent {
        this.plan(planId);
        const intent = Object.hasOwn(this.state.intents, intentKey) ? this.state.intents[intentKey] : undefined;
        if (!intent || intent.planId !== planId) throw new ApiFailure('NOT_FOUND', 'intentKey');
        return intent;
    }

    private view(id: string): PlanView {
        this.plan(id);
        const view = this.engine.core.view(this.engine.host.state, id, this.now);
        if (!view) throw new ApiFailure('NOT_FOUND');
        return view;
    }

    /** 核心沒有採用（例如落盤失敗）時，不可回報成功 */
    private run(done: boolean): void {
        if (!done) throw new ApiFailure('SAFE_MODE');
    }

    // ───────── 查詢 ─────────

    status(): EngineStatus {
        const { engine, state } = this;
        const { config, core, host } = engine;
        const today = taipei(this.now).date;
        const plans = Object.values(state.plans);
        const sent = Object.values(state.intents).filter(i => taipei(i.preparedAt).date === today && i.dispatch !== 'notSent' && i.dispatch !== 'shadow');
        const entries = sent.filter(i => i.intent === 'entry');
        const amount = (i: SendIntent) => i.order.price * i.order.quantity * (i.order.lot === 'Common' ? 1_000 : 1);
        const stopped = !host.writable || !engine.webReachable || state.pausedAll.on;
        return {
            rev: host.rev, now: this.now, ready: this.ready(), version: config.version, schema: SCHEMA_VERSION, send: config.send,
            env: engine.env, instanceId: engine.instanceId,
            exposure: { ...config.exposure, serverNames: config.serverNames.length > 0, writable: exposureWritable(config.exposure) },
            pausedAll: state.pausedAll, entryStopped: state.entryStopped,
            safeMode: !host.writable, webReachable: engine.webReachable, clockSkewMs: engine.feed.clockSkewMs(),
            feed: engine.feed.health(), limits: config.limits,
            usage: {
                entriesToday: entries.length,
                entryAmountToday: entries.reduce((sum, i) => sum + amount(i), 0),
                exitsToday: sent.length - entries.length,
                activePlans: plans.filter(p => LIVE_PLAN.has(p.status)).length,
                watchedSymbols: core.watched(host.state).length,
            },
            features: [...FIRST_BATCH_FEATURES],
            accounts: engine.accounts.views(engine.env),
            browsers: Object.values(state.browsers),
            attention: plans.filter(p => this.needsAttention(p)).length,
            unprotected: stopped ? core.unprotected(host.state) : [],
        };
    }

    /** 引擎正在判斷條件：對帳完成、環境已知、行情連線正常。全部暫停另外回報，不算在內 */
    private ready(): boolean {
        const { engine } = this;
        return engine.host.writable && engine.ready && engine.env !== null && engine.feed.watching;
    }

    /** 真的正在保護部位的出場條件；瀏覽器會因此拒絕設定同一部位的停損，所以不確定的一律不列 */
    private protecting(p: Plan): boolean {
        if (p.action.intent !== 'exit') return false;
        // 沒有當日合約資料或這檔行情中斷時不會判斷；觸發後先問的不會自動送單
        if (p.status === 'armed') return p.onFire === 'send' && this.engine.hasSession(p.contract) && this.engine.feed.covers(p.contract.code);
        return (p.status === 'firing' || p.status === 'needsConfirm') && this.intents(p.id).some(i =>
            i.dispatch === 'prepared' || i.dispatch === 'dispatchStarted' || i.dispatch === 'unknown' || (i.dispatch === 'accepted' && !i.progress.terminal));
    }

    private needsAttention(p: Plan): boolean {
        if (p.alert) return true;
        if (p.status === 'cancelled' || p.status === 'expired') return false;
        if (this.intents(p.id).some(i => i.dispatch === 'unknown' || (i.progress.reserved && !i.progress.terminal))) return true;
        return p.status === 'needsConfirm' || (p.status !== 'done' && p.reason !== null && REASONS[p.reason].needsAction);
    }

    plans(req: ApiRequest<'GET /cond/v1/plans'>): ApiResponse<'GET /cond/v1/plans'> {
        const { rev } = this.engine.host;
        const all = Object.values(this.state.plans);
        // 監看中的條件目前值一直在變，但不會增加 rev；全部結束後才能省略
        if (req.rev === rev && !all.some(p => LIVE_PLAN.has(p.status))) return { rev, plans: null };
        const views = all.sort((a, b) => b.createdAt - a.createdAt).map(p => this.view(p.id));
        return { rev, plans: views };
    }

    planDetail(id: string): ApiResponse<'GET /cond/v1/plans/:id'> {
        const view = this.view(id);
        const { core, host } = this.engine;
        return { ...view, history: host.history.filter(h => h.planId === id), candidates: core.candidates(host.state, id) };
    }

    events({ after = 0 }: ApiRequest<'GET /cond/v1/events'>): ApiResponse<'GET /cond/v1/events'> {
        const newer = this.engine.host.history.filter(h => h.seq > after);
        const events = newer.slice(0, EVENTS_PAGE);
        return { events, next: newer.length > events.length ? events.at(-1)!.seq : Math.max(after, this.engine.host.rev) };
    }

    async closable({ accountKey, code }: ApiRequest<'GET /cond/v1/closable'>): Promise<ApiResponse<'GET /cond/v1/closable'>> {
        const { engine } = this;
        if (!engine.accounts.get(accountKey)) throw new ApiFailure('NOT_FOUND', 'accountKey');
        if (!engine.env) throw new ApiFailure('FEED_UNAVAILABLE');
        const position: PositionKey = { env: engine.env, accountKey, code, cond: FIRST_BATCH_SCOPE.cond, exitSide: 'Sell' };
        const read = await engine.portfolioFor([position]);
        const quote = engine.core.closable(engine.host.state, position, this.now);
        // 沒有讀到時不可用舊的數字
        return read.orders && read.positions?.some(p => p.position.code === code) ? quote : { ...quote, held: null, available: null };
    }

    // ───────── 建立 ─────────

    private sweep(): void {
        const { now } = this;
        for (const [id, d] of this.drafts) if (d.response.expiresAt <= now) this.drafts.delete(id);
        // 比草稿多留一段時間，過期後重送同一個 requestId 會得到 DRAFT_EXPIRED 而不是新草稿
        for (const [id, r] of this.requests) if (now - r.at > DRAFT_TTL_MS * 2) this.requests.delete(id);
        for (const [id, o] of this.offers) if (o.expiresAt <= now) this.offers.delete(id);
    }

    async draft(input: ApiRequest<'POST /cond/v1/drafts'>): Promise<DraftResponse> {
        this.writable();
        this.environment();
        this.sweep();
        const hash = sha256(JSON.stringify(input));
        let request = this.requests.get(input.requestId);
        if (request && request.hash !== hash) throw new ApiFailure('INVALID_INPUT', 'requestId', '同一個 requestId 的內容不同');
        if (!request) {
            if (this.requests.size >= MAX_DRAFTS) throw new ApiFailure('LIMIT_EXCEEDED');
            request = { hash, draft: this.build(input), at: this.now };
            this.requests.set(input.requestId, request);
            // 失敗的可以用同一個 requestId 重試
            request.draft.catch(() => { this.requests.delete(input.requestId); });
        }
        const { response } = await request.draft;
        if (response.expiresAt <= this.now) throw new ApiFailure('DRAFT_EXPIRED');
        return response;
    }

    private async build(input: ApiRequest<'POST /cond/v1/drafts'>): Promise<Draft> {
        const { core, host } = this.engine;
        const { plans: inputs, ctx } = await this.context(input.plans, true);
        this.writable();
        const built = core.buildDraft(host.state, { plans: inputs, group: input.group, replaces: input.replaces }, ctx);
        if (!built.ok) throw ApiFailure.from(built);
        const signed = new Map(built.plans.map(p => [p.id, { ...p, digest: sha256(core.canonicalPlan(p)) }]));
        const plans = [...signed.values()];
        const draftId = randomUUID();
        const draft: Draft = {
            input, plans, armed: null,
            response: {
                draftId,
                digest: sha256(plans.map(p => p.digest).join('\n')),
                previews: built.previews.map(p => ({ ...p, plan: signed.get(p.plan.id) ?? p.plan })),
                expiresAt: this.now + DRAFT_TTL_MS,
            },
        };
        this.drafts.set(draftId, draft);
        return draft;
    }

    /** 第一批還不能正確處理的股票：建立時就拒絕並說明 */
    private supported(info: StockInfo, field: string): void {
        // 核心以 1,000 股為一張計算可賣數量
        if (info.unit !== 1_000) throw new ApiFailure('FEATURE_NOT_ENABLED', field, '這檔股票一張不是 1,000 股，尚未支援條件單');
        const interval = info.disposition_match_interval_min;
        if (interval !== null) {
            throw new ApiFailure('FEATURE_NOT_ENABLED', field, interval === undefined ? '無法確認這檔股票是不是處置股，請稍後再試'
                : `這檔是處置股，約每 ${interval} 分鐘才撮合一次，條件無法即時判斷，尚未支援`);
        }
    }

    /** 讀好核心需要的全部資料；合約內容以 sidecar 為準，不採用用戶端送來的名稱與交易所 */
    private async context(inputs: PlanInput[], creating: boolean): Promise<{ plans: PlanInput[]; ctx: DraftContext }> {
        const { engine } = this;
        const resolved = new Map<string, ContractRef>();
        const resolve = async (c: ContractRef, field: string): Promise<ContractRef> => {
            const known = resolved.get(c.code);
            if (known) return known;
            if (c.securityType !== FIRST_BATCH_SCOPE.securityType) throw new ApiFailure('FEATURE_NOT_ENABLED', field);
            let info;
            try {
                info = await engine.facts.ensureInfo(c);
            } catch (error) {
                if (error instanceof SidecarHttpError && error.status < 500) throw new ApiFailure('INVALID_INPUT', field, '找不到這個商品');
                throw new ApiFailure('FEED_UNAVAILABLE', field);
            }
            if (info.code !== c.code) throw new ApiFailure('INVALID_INPUT', field, '找不到這個商品');
            if (info.security_type !== c.securityType) throw new ApiFailure('FEATURE_NOT_ENABLED', field);
            if (creating) this.supported(info, field);
            const ref: ContractRef = {
                securityType: c.securityType, exchange: info.exchange ?? '', code: info.code, targetCode: info.target_code || null, name: info.name ?? '',
            };
            resolved.set(c.code, ref);
            return ref;
        };
        const plans: PlanInput[] = [];
        for (const [i, input] of inputs.entries()) {
            const account = engine.accounts.get(input.accountKey);
            if (!account) throw new ApiFailure('INVALID_INPUT', `plans[${i}].accountKey`, REASONS.accountMissing.text);
            const contract = await resolve(input.contract, `plans[${i}].contract.code`);
            const all = [];
            for (const [j, leaf] of input.rule.all.entries()) all.push({ ...leaf, contract: await resolve(leaf.contract, `plans[${i}].rule.all[${j}].contract.code`) });
            plans.push({ ...input, contract, rule: { all } });
        }
        const contracts = [...resolved.values()];
        const env = engine.env;
        const positions = env ? plans.map(p => positionOf({ env, account: { key: p.accountKey }, contract: p.contract, action: p.action })) : [];
        const [portfolio] = await Promise.all([
            engine.portfolioFor(positions, { holdings: plans.some(p => p.action.intent === 'exit') }),
            // 讀不到最新報價就不建立：手上的可能是停止監看前的舊價。確認送出時行情還在監看，不因此擋住停損
            engine.facts.refreshQuotes(contracts).catch(() => { if (creating) throw new ApiFailure('FEED_UNAVAILABLE'); }),
        ]);
        const facts = contracts.map(c => engine.facts.facts(c, this.state));
        if (facts.some(f => f === null)) throw new ApiFailure('FEED_UNAVAILABLE');
        this.environment();
        return {
            plans,
            ctx: {
                now: this.now, gates: engine.gates(), limits: engine.config.limits, features: FIRST_BATCH_FEATURES,
                accounts: engine.accounts.views(engine.env), contracts: facts.map(f => f!),
                positions: portfolio.positions, orders: portfolio.orders,
                ids: Array.from({ length: IDS_PER_DRAFT }, () => randomUUID()),
            },
        };
    }

    async arm(draftId: string, req: ApiRequest<'POST /cond/v1/drafts/:id/arm'>): Promise<ApiResponse<'POST /cond/v1/drafts/:id/arm'>> {
        const { engine } = this;
        const { core, host } = engine;
        this.writable();
        const find = (): Draft => {
            const draft = this.drafts.get(draftId);
            if (!draft) throw new ApiFailure('DRAFT_EXPIRED');
            if (draft.response.digest !== req.digest) throw new ApiFailure('DIGEST_MISMATCH');
            return draft;
        };
        const done = (planIds: string[]) => ({ rev: host.rev, planIds });
        const draft = find();
        if (draft.armed) return done(draft.armed);
        if (draft.response.expiresAt <= this.now) throw new ApiFailure('DRAFT_EXPIRED');
        const acknowledged = new Set<WarningCode>(req.acknowledged);
        const missing = draft.response.previews.flatMap(p => p.warnings).find(w => !acknowledged.has(w));
        if (missing) throw new ApiFailure('INVALID_INPUT', 'acknowledged', undefined, { warning: missing });

        // 預覽到啟用之間情況可能改變：用最新資料重新檢查一次，不採用新的結果
        const { plans, ctx } = await this.context(draft.input.plans, true);
        this.writable();
        if (find().armed) return done(draft.armed!);
        if (draft.response.expiresAt <= this.now) throw new ApiFailure('DRAFT_EXPIRED');
        if (draft.plans.some(p => p.env !== engine.env)) throw new ApiFailure('ENV_MISMATCH');
        const again = core.buildDraft(host.state, { plans, group: draft.input.group, replaces: draft.input.replaces }, ctx);
        if (!again.ok) throw ApiFailure.from(again);
        const added = again.previews.flatMap(p => p.warnings).find(w => !acknowledged.has(w));
        if (added) throw new ApiFailure('DIGEST_MISMATCH', undefined, undefined, { warning: added });

        this.run(engine.command({ op: 'arm', draftId, plans: draft.plans }));
        const planIds = draft.plans.map(p => p.id);
        if (planIds.some(id => !this.state.plans[id])) throw new ApiFailure('BAD_STATE');
        draft.armed = planIds;
        engine.syncWatched();
        for (const p of draft.plans) engine.resendSession(p.contract);
        void engine.subscribeReports();
        return done(planIds);
    }

    // ───────── 暫停、恢復、取消 ─────────

    pause(id: string, rev: number): PlanView {
        this.writable();
        const plan = this.planAt(id, rev);
        if (plan.status === 'paused') return this.view(id);
        this.stopSending(plan);
        if (this.plan(id).status === 'firing') throw new ApiFailure('ALREADY_DISPATCHED');
        if (!['armed', 'held', 'suspended'].includes(this.plan(id).status)) {
            // 已攔下還沒送出的那一筆，就算條件本身不能再暫停
            if (plan.status === 'firing') return this.view(id);
            throw new ApiFailure('BAD_STATE');
        }
        this.run(this.engine.command({ op: 'pause', planId: id }));
        if (this.plan(id).status !== 'paused') throw new ApiFailure('BAD_STATE');
        return this.view(id);
    }

    cancel(id: string, rev: number): PlanView {
        this.writable();
        const plan = this.planAt(id, rev);
        if (plan.status === 'cancelled') return this.view(id);
        this.stopSending(plan);
        const { status } = this.plan(id);
        if (status === 'firing') throw new ApiFailure('ALREADY_DISPATCHED');
        if (!LIVE_PLAN.has(status)) {
            if (plan.status === 'firing') return this.view(id);
            throw new ApiFailure('BAD_STATE');
        }
        this.run(this.engine.command({ op: 'cancel', planId: id }));
        if (this.plan(id).status !== 'cancelled') throw new ApiFailure('BAD_STATE');
        return this.view(id);
    }

    /** 已觸發但全部還在排隊：撤下來。任何一筆已開始送出就回 ALREADY_DISPATCHED，不可顯示成已取消 */
    private stopSending(plan: Plan): void {
        if (plan.status !== 'firing') return;
        // 先前幾次已有結果，只看最新這一次
        const all = this.intents(plan.id);
        const attempt = Math.max(...all.map(i => i.attempt));
        const intents = all.filter(i => i.attempt === attempt);
        if (!intents.length || intents.some(i => i.dispatch !== 'prepared')) throw new ApiFailure('ALREADY_DISPATCHED');
        this.engine.dispatcher.withdraw(plan.id);
    }

    resume(id: string, req: ApiRequest<'POST /cond/v1/plans/:id/resume'>): PlanView {
        this.writable();
        const plan = this.planAt(id, req.rev);
        if (plan.status !== 'paused' && plan.status !== 'held') throw new ApiFailure('BAD_STATE');
        if (this.state.pausedAll.on) throw new ApiFailure('BAD_STATE', undefined, REASONS.pausedAll.text, { reason: 'pausedAll' });
        if (plan.reason && REASONS[plan.reason].needsAction && !req.acknowledged.includes(plan.reason)) {
            throw new ApiFailure('BAD_STATE', 'acknowledged', REASONS[plan.reason].text, { reason: plan.reason });
        }
        this.run(this.engine.command({ op: 'resume', planId: id }));
        return this.view(id);
    }

    pauseAll(req: ApiRequest<'POST /cond/v1/pause-all'>): ApiResponse<'POST /cond/v1/pause-all'> {
        this.writable();
        const before = Object.values(this.state.plans).filter(p => ['armed', 'held', 'suspended', 'needsConfirm'].includes(p.status)).length;
        if (!this.state.pausedAll.on) this.run(this.engine.pauseAll(req.reason));
        // 還在排隊的由 startDispatch 的閘門擋下；這裡只列出來不及攔下的
        const late = [...new Set(Object.values(this.state.intents).filter(beyondRecall).map(i => i.planId))];
        return { rev: this.engine.host.rev, paused: before, alreadyDispatched: late };
    }

    resumeAll(rev: number): ApiResponse<'POST /cond/v1/resume-all'> {
        this.writable();
        const { host } = this.engine;
        // 只看條件單內容：每個開著的頁面都會定時回報並增加 rev，要求完全相同會一直失敗
        if (rev < host.contentRev || rev > host.rev) throw new ApiFailure('REV_CONFLICT', undefined, undefined, { rev: host.rev });
        const watching = () => Object.values(this.state.plans).filter(p => p.status === 'armed').length;
        const before = watching();
        this.run(this.engine.command({ op: 'resumeAll', reason: 'userPaused' }));
        return { rev: host.rev, resumed: Math.max(0, watching() - before) };
    }

    // ───────── 待確認 ─────────

    async confirmOffer(id: string, rev: number): Promise<ConfirmOffer> {
        this.writable();
        this.confirmable(this.planAt(id, rev));
        this.sweep();
        const { ctx } = await this.context([this.asInput(this.plan(id))], false);
        this.writable();
        this.confirmable(this.planAt(id, rev));
        const built = this.engine.core.buildOffer(this.engine.host.state, id, ctx);
        if (!built.ok) throw ApiFailure.from(built);
        const body = { ...built.offer, expiresAt: Math.min(built.offer.expiresAt, this.now + CONFIRM_TTL_MS) };
        // 隨機值讓每份報價的 digest 不同，用過的不會因內容相同而再次有效
        const offer: ConfirmOffer = { ...body, confirmDigest: sha256(`${randomUUID()}\n${JSON.stringify(body)}`) };
        for (const [digest, o] of this.offers) if (o.planId === id) this.offers.delete(digest);
        this.offers.set(offer.confirmDigest, offer);
        return offer;
    }

    private confirmable(plan: Plan): void {
        if (plan.status !== 'needsConfirm') throw new ApiFailure('BAD_STATE');
        if (this.state.pausedAll.on) throw new ApiFailure('BAD_STATE', undefined, REASONS.pausedAll.text, { reason: 'pausedAll' });
        this.environment();
        if (plan.env !== this.engine.env) throw new ApiFailure('ENV_MISMATCH');
    }

    private asInput(p: Plan): PlanInput {
        return {
            accountKey: p.account.key, contract: p.contract, rule: p.rule, onFire: p.onFire, action: p.action,
            validity: { kind: 'today' }, protect: p.protect, note: p.note,
        };
    }

    async confirm(id: string, digest: string): Promise<PlanView> {
        this.writable();
        const plan = this.plan(id);
        const offer = this.offers.get(digest);
        if (!offer || offer.planId !== id || offer.expiresAt <= this.now) throw new ApiFailure('CONFIRM_EXPIRED');
        // 先作廢再檢查：同一份報價不論結果如何都只能用一次
        this.offers.delete(digest);
        this.confirmable(plan);
        if (plan.rev !== offer.rev) throw new ApiFailure('REV_CONFLICT', undefined, undefined, { rev: plan.rev });
        if (offer.env !== this.engine.env || offer.instanceId !== this.engine.instanceId) throw new ApiFailure('ENV_MISMATCH');
        const last = this.engine.facts.quote(plan.contract.code)?.last ?? null;
        if (last !== null && (last < offer.priceRange.min || last > offer.priceRange.max)) {
            throw new ApiFailure('CONFIRM_EXPIRED', undefined, '最新價已超出確認時的範圍，請重新確認');
        }
        const before = this.engine.host.rev;
        this.run(this.engine.confirm(offer));
        const finished = await this.engine.prepared(id, CONFIRM_WAIT_MS);
        this.writable();
        const now = this.plan(id);
        if (finished && now.status === 'needsConfirm') {
            const reason = this.engine.host.history.filter(h => h.planId === id && h.seq > before && h.reason).at(-1)?.reason ?? now.reason ?? 'planChanged';
            throw new ApiFailure('CONFIRM_BLOCKED', undefined, REASONS[reason].text, { reason });
        }
        return this.view(id);
    }

    /** 使用者看過結束後才發生的事 */
    acknowledge(id: string, rev: number): PlanView {
        this.writable();
        this.planAt(id, rev);
        this.run(this.engine.command({ op: 'acknowledge', planId: id }));
        return this.view(id);
    }

    resolve(id: string, { intentKey, decision }: ApiRequest<'POST /cond/v1/plans/:id/resolve'>): PlanView {
        this.writable();
        const intent = this.intent(id, intentKey);
        if (intent.dispatch !== 'unknown') throw new ApiFailure('BAD_STATE');
        const { core, host } = this.engine;
        if (decision.result === 'found' && !core.candidates(host.state, id).some(r => r.ref.tradeId === decision.tradeId)) {
            throw new ApiFailure('INVALID_INPUT', 'decision.tradeId');
        }
        this.run(this.engine.command({ op: 'resolve', intentKey, decision }));
        return this.view(id);
    }

    cancelOrder(id: string, intentKey: string): PlanView {
        this.writable();
        const intent = this.intent(id, intentKey);
        if (this.engine.config.send === 'off') throw new ApiFailure('SEND_DISABLED');
        if (intent.dispatch !== 'accepted' || intent.progress.terminal || !intent.ref?.tradeId) throw new ApiFailure('BAD_STATE');
        if (this.engine.env !== intent.position.env) throw new ApiFailure('ENV_MISMATCH');
        // trade_id 換了 sidecar 程序就失效，要先以標記接回
        if (intent.ref.instanceId !== this.engine.instanceId) throw new ApiFailure('BAD_STATE', undefined, REASONS.instanceChanged.text, { reason: 'instanceChanged' });
        const result = this.engine.requestCancel(intentKey);
        if (result === 'notSaved') throw new ApiFailure('SAFE_MODE');
        if (result === 'rejected') throw new ApiFailure('BAD_STATE');
        return this.view(id);
    }

    // ───────── 瀏覽器 ─────────

    lease(req: ApiRequest<'POST /cond/v1/leases'>): ApiResponse<'POST /cond/v1/leases'> {
        if (!CLIENT_ID.test(req.clientId)) throw new ApiFailure('INVALID_INPUT', 'clientId');
        const { now } = this;
        const leaseUntil = now + LEASE_TTL_MS;
        const { core, host, config } = this.engine;
        const reply = (engineExits: PositionKey[], conflicts: string[]) => ({
            leaseUntil, watched: core.watched(host.state), engineExits, conflicts, pausedAll: this.state.pausedAll.on, safeMode: !host.writable,
        });
        // 安全模式不會送單，瀏覽器的停損停利不必讓路；也要讓它知道引擎目前沒有保護
        if (!host.writable) return reply([], []);
        const known = Object.values(this.state.browsers);
        if (!Object.hasOwn(this.state.browsers, req.clientId) && known.length >= MAX_BROWSERS) {
            // 只清掉已過期、而且沒有停損停利與當日虧損上限的；有的話必須由使用者解除
            const old = known.filter(b => b.leaseUntil < now && !b.exits?.length && !(b.entryBlocked && now - b.receivedAt < DAY_MS)).sort((a, b) => a.receivedAt - b.receivedAt)[0];
            if (!old) throw new ApiFailure('LIMIT_EXCEEDED');
            this.run(this.engine.command({ op: 'dismissBrowser', clientId: old.clientId }));
        }
        if (!this.engine.command({ op: 'browser', digest: { ...req, receivedAt: now, leaseUntil } })) return reply([], []);
        const live = Object.values(this.state.plans).filter(p => LIVE_PLAN.has(p.status));
        // 沒列出的條件恢復監看前，核心會再檢查瀏覽器摘要，不會兩邊同時有效
        const active = config.send === 'simulation' && !this.state.pausedAll.on && this.ready();
        const exits = active ? live.filter(p => this.protecting(p)) : [];
        return reply(exits.map(positionOf), live.filter(p => p.reason === 'browserConflict').map(p => p.id));
    }

    dismissBrowser(clientId: string): ApiResponse<'POST /cond/v1/browsers/:id/dismiss'> {
        this.writable();
        if (!Object.hasOwn(this.state.browsers, clientId)) throw new ApiFailure('NOT_FOUND');
        this.run(this.engine.command({ op: 'dismissBrowser', clientId }));
        return { rev: this.engine.host.rev };
    }
}
