// src/cond/server/dispatcher.ts — fork：單一送單佇列（docs/fork/conditional-orders.md §7.2）。
//
// 出場優先，其次刪單、進場。所有等待（世代等待、速率、/info）都在取出工作之前完成；
// 取出後到請求交給 socket 為止全部同步，中間不可加入 await，否則暫停、取消或換環境會插進來。
// 等待券商回應時不佔用佇列，下一筆出場不必等前一筆的逾時。

import type { Core } from '../core/contract';
import {
    INFO_FRESH_MS, REASONS,
    type CoreInput, type DispatchOutcome, type Gates, type Intent, type IntentKey, type OrderRef, type ReasonCode, type SendIntent,
} from '../core/model';
import type { Account } from '../../lib/types/portfolio';
import { sleep, type Clock } from './clock';
import type { EngineConfig } from './config';
import type { EngineHost } from './engine-host';
import type { FactsStore } from './facts';
import { RequestError } from './http-request';
import type { Logger } from './logger';
import { httpFailure, placeBody, placeOutcome } from './order-map';
import type { SidecarClient } from './sidecar-client';

/** 券商上限是 250 筆／10 秒；引擎用不到那麼多 */
const RATE_WINDOW_MS = 1_000;
const RATE_MAX = 5;
/** /info 還剩不到這麼久就先更新，避免送出時剛好過期 */
const INFO_MARGIN_MS = 1_000;

type Job =
    | { kind: 'dispatch'; intentKey: IntentKey; rank: number }
    | { kind: 'cancel'; cancelKey: string; rank: number };
type CancelStatus = Extract<CoreInput, { type: 'cancelProgress' }>['status'];
const RANK = { exit: 0, cancel: 1, entry: 2 } as const;

/** 最近一次 /info；startedAt 是開始查詢的時間 */
export interface InfoView { simulation: boolean | null; instanceId: string | null; startedAt: number }

export interface DispatcherDeps {
    core: Core;
    host: EngineHost;
    client: SidecarClient;
    facts: FactsStore;
    clock: Clock;
    log: Logger;
    config: Pick<EngineConfig, 'send' | 'sjProduction' | 'limits'>;
    gates(): Gates;
    info(): InfoView | null;
    refreshInfo(): Promise<void>;
    account(key: string): Account | undefined;
    scrub(text: string): string;
    /** 取得世代後等前一個實例的請求結束 */
    readyAt: number;
    /** 送出有結果之後：對帳、檢查 instance */
    onSettled(intent: SendIntent, outcome: DispatchOutcome): void;
    onCancelSettled(): void;
}

export class Dispatcher {
    private queue: Job[] = [];
    private pumping = false;
    private stopped = false;
    private readonly sentAt: number[] = [];
    /** 這個程序已經送出過的 key：不論狀態如何都不會再送一次 */
    private readonly sent = new Set<string>();
    private inFlight = 0;

    constructor(private readonly deps: DispatcherDeps) {}

    stop(): void {
        this.stopped = true;
        this.queue = [];
    }

    /** 正常關閉：不再送出新的，等已送出的有結果；等不到的重啟後會是不明 */
    async drain(ms: number): Promise<void> {
        this.stop();
        for (let waited = 0; this.inFlight > 0 && waited < ms; waited += 50) await sleep(this.deps.clock, 50);
    }

    /** 有出場單在排隊或任何請求在等回應時，不可開始向券商對帳 */
    get busy(): boolean {
        return this.inFlight > 0 || this.queue.some(j => j.rank === RANK.exit);
    }

    dispatch(intentKeys: IntentKey[], priority: Intent): void {
        for (const intentKey of intentKeys) {
            if (this.queue.some(j => j.kind === 'dispatch' && j.intentKey === intentKey)) continue;
            this.queue.push({ kind: 'dispatch', intentKey, rank: RANK[priority] });
        }
        void this.pump();
    }

    cancel(cancelKey: string): void {
        if (this.queue.some(j => j.kind === 'cancel' && j.cancelKey === cancelKey)) return;
        this.queue.push({ kind: 'cancel', cancelKey, rank: RANK.cancel });
        void this.pump();
    }

    /** 使用者取消還在排隊的 intent：移出佇列並記為未送出。已開始送出的不受影響 */
    withdraw(planId: string): void {
        const { host, clock } = this.deps;
        for (const intent of Object.values(host.engine.intents)) {
            if (intent.planId !== planId || intent.dispatch !== 'prepared') continue;
            this.queue = this.queue.filter(j => j.kind !== 'dispatch' || j.intentKey !== intent.key);
            host.step({
                type: 'dispatchResult', now: clock.now(), intentKey: intent.key,
                outcome: { status: 'notSent', code: 'WITHDRAWN', message: REASONS.userPaused.text, ref: null },
            });
        }
    }

    private async pump(): Promise<void> {
        if (this.pumping) return;
        this.pumping = true;
        try {
            while (!this.stopped && this.queue.length) {
                await this.waitForSlot();
                if (this.stopped) return;
                this.queue.sort((a, b) => a.rank - b.rank);
                const job = this.queue.shift();
                if (!job) continue;
                if (job.kind === 'dispatch') this.sendIntent(job.intentKey);
                else this.sendCancel(job.cancelKey);
            }
        } finally {
            this.pumping = false;
        }
    }

    private async waitForSlot(): Promise<void> {
        const { clock, readyAt, info, refreshInfo, config } = this.deps;
        await sleep(clock, readyAt - clock.now());
        while (!this.stopped) {
            const now = clock.now();
            while (this.sentAt.length && now - this.sentAt[0]! >= RATE_WINDOW_MS) this.sentAt.shift();
            if (this.sentAt.length < RATE_MAX) break;
            await sleep(clock, this.sentAt[0]! + RATE_WINDOW_MS - now);
        }
        if (config.send === 'off') return;
        for (let attempt = 0; attempt < 2 && !this.stopped; attempt++) {
            const known = info();
            if (known && clock.now() - known.startedAt < INFO_FRESH_MS - INFO_MARGIN_MS) return;
            // 讀不到就交給閘門擋下，不在這裡無限等待
            await refreshInfo();
        }
    }

    // ───────── 送出 ─────────

    /** 模擬環境的三道硬性保護；與核心的閘門各自獨立，任一不符就不送 */
    simulationGuard(target: { env: string; planEnv: string; instanceId: string | null }): ReasonCode | null {
        const { config, info, clock } = this.deps;
        if (config.sjProduction !== 'false') return 'productionBlocked';
        const known = info();
        const age = known ? clock.now() - known.startedAt : Infinity;
        if (!known || known.simulation !== true || age < 0 || age > INFO_FRESH_MS) return 'envMismatch';
        if (!known.instanceId || known.instanceId !== target.instanceId) return 'instanceChanged';
        if (config.send !== 'simulation' || target.env !== 'simulation' || target.planEnv !== 'simulation') return 'productionBlocked';
        return null;
    }

    private settle(intentKey: IntentKey, outcome: DispatchOutcome): void {
        const { host, clock, log, scrub } = this.deps;
        const safe = 'message' in outcome ? { ...outcome, message: scrub(outcome.message) } : outcome;
        log.info('dispatchResult', { intent: intentKey, status: safe.status, code: 'code' in safe ? safe.code : undefined });
        host.step({ type: 'dispatchResult', now: clock.now(), intentKey, outcome: safe });
        const intent = host.engine.intents[intentKey];
        if (intent) this.deps.onSettled(intent, safe);
    }

    private blocked(intentKey: IntentKey, reason: ReasonCode): void {
        this.settle(intentKey, { status: 'notSent', code: reason, message: REASONS[reason].text, ref: null });
    }

    private sendIntent(intentKey: IntentKey): void {
        const { core, host, facts, clock, config, gates, client, log } = this.deps;
        const intent = host.engine.intents[intentKey];
        if (!intent || intent.dispatch !== 'prepared' || !host.writable || this.sent.has(intentKey)) return;
        if (config.send === 'off') return this.settle(intentKey, { status: 'shadow' });
        const account = this.deps.account(intent.position.accountKey);
        if (!account) return this.blocked(intentKey, 'accountMissing');
        const contract = facts.facts(intent.order.contract, host.engine);
        if (!contract) return this.blocked(intentKey, 'noReference');

        const now = clock.now();
        const started = core.startDispatch(host.state, intentKey, { now, gates: gates(), limits: config.limits, contract });
        if (!host.apply(started, now)) return;
        if (!started.ok) {
            log.info('dispatchBlocked', { intent: intentKey, reason: started.reason });
            return;
        }
        // 已經 fsync。從這裡到送出之間只有同步檢查
        const reason = core.finalCheck(host.state, intentKey, gates())
            ?? this.simulationGuard({ env: intent.position.env, planEnv: host.engine.plans[intent.planId]?.env ?? '', instanceId: intent.instanceId });
        if (reason) return this.blocked(intentKey, reason);

        this.sent.add(intentKey);
        this.sentAt.push(clock.now());
        log.info('orderSent', { intent: intentKey });
        this.track(() => client.placeOrder(placeBody(intent, account)), reply => {
            this.settle(intentKey, placeOutcome(reply, intent.instanceId, clock.now()));
        }, sent => {
            this.settle(intentKey, sent
                ? { status: 'unknown', code: 'NO_REPLY', message: '', ref: null }
                : { status: 'notSent', code: 'NOT_CONNECTED', message: '', ref: null });
        });
    }

    /** 同步送出，之後一定會回報結果：送出或處理回應時的任何例外都當成結果不明 */
    private track<T>(send: () => Promise<T>, onReply: (reply: T) => void, onError: (sent: boolean) => void): void {
        this.inFlight += 1;
        let request: Promise<T>;
        try { request = send(); } catch (error) { request = Promise.reject(error instanceof Error ? error : new Error('send')); }
        request.then(onReply)
            .catch((error: unknown) => onError(!(error instanceof RequestError) || error.sent))
            .catch(() => this.deps.log.warn('dispatchHandlerFailed'))
            .finally(() => { this.inFlight -= 1; });
    }

    // ───────── 刪單 ─────────

    /** 刪單由核心管理；這裡只在 dispatchStarted 落盤後送一次，並回報結果 */
    private sendCancel(cancelKey: string): void {
        const { host, clock, client, log } = this.deps;
        const cancel = host.engine.cancels[cancelKey];
        const intent = cancel && host.engine.intents[cancel.intentKey];
        if (!cancel || cancel.status !== 'prepared' || !host.writable || this.sent.has(cancelKey)) return;
        const report = (status: CancelStatus) => host.step({ type: 'cancelProgress', now: clock.now(), cancelKey, status });
        const ref: OrderRef | null | undefined = intent?.ref;
        // trade_id 只在同一個 sidecar 程序內有效
        const guard = () => (!intent || !ref?.tradeId ? 'instanceChanged' as const
            : this.simulationGuard({ env: intent.position.env, planEnv: host.engine.plans[intent.planId]?.env ?? '', instanceId: ref.instanceId }));
        if (guard()) { report('notSent'); return; }
        // 沒有落盤、或核心不同意開始，就不送
        if (!report('dispatchStarted') || host.engine.cancels[cancelKey]?.status !== 'dispatchStarted') return;
        if (guard()) { report('notSent'); return; }
        this.sent.add(cancelKey);
        this.sentAt.push(clock.now());
        log.info('cancelSent', { cancel: cancelKey });
        const done = (status: CancelStatus) => {
            log.info('cancelResult', { cancel: cancelKey, status });
            report(status);
            this.deps.onCancelSettled();
        };
        this.track(() => client.cancelOrder(ref!.tradeId!), reply => {
            done(reply.status >= 200 && reply.status <= 299 ? 'accepted' : httpFailure(reply).status);
        }, sent => done(sent ? 'unknown' : 'notSent'));
    }
}
