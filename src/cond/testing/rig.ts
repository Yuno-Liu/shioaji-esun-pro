// src/cond/testing/rig.ts — fork：把引擎、假 sidecar、假時鐘與暫存狀態目錄接起來的測試台。

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Core } from '../core/contract';
import { core as realCore } from '../core/index';
import type { Plan, PlanInput, SendIntent } from '../core/model';
import { condAccountKey } from '../client/account-key';
import { readConfig, type EngineConfig } from '../server/config';
import { Engine } from '../server/engine';
import { ApiServer } from '../server/http-api';
import { createLogger } from '../server/logger';
import { FakeSidecar, TEST_ACCOUNT } from './fake-sidecar';
import { ManualClock } from './manual-clock';

/** 2026-12-23（星期三）台北 10:00 */
export const OPEN_AT = Date.UTC(2026, 11, 23, 2, 0, 0);
export const ACCOUNT_KEY = condAccountKey(TEST_ACCOUNT);
export const TOKEN = 'test-token-0123456789';

export const quoteTime = (ms: number): { date: string; time: string } => {
    const iso = new Date(ms + 8 * 3600_000).toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 23) };
};

export interface RigOptions {
    env?: Record<string, string | undefined>;
    /** 預設是真正的核心 */
    core?: Core;
    sendDelayMs?: number;
    at?: number;
}
export interface Reply { status: number; json: Record<string, never> & { error?: { code: string; field?: string }; [key: string]: unknown }; headers: http.IncomingHttpHeaders; text: string }

export class Rig {
    readonly logs: string[] = [];
    readonly engines: Engine[] = [];
    engine!: Engine;
    api: ApiServer | null = null;
    private port = 0;
    /** 發出的回應全文，檢查有沒有外流個資 */
    readonly responses: string[] = [];

    private constructor(
        readonly clock: ManualClock, readonly sidecar: FakeSidecar, readonly stateDir: string, private readonly options: RigOptions,
    ) {}

    static async create(options: RigOptions = {}): Promise<Rig> {
        const clock = new ManualClock(options.at ?? OPEN_AT);
        const sidecar = await FakeSidecar.start({ time: () => quoteTime(clock.now()) });
        const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-engine-'));
        const rig = new Rig(clock, sidecar, stateDir, options);
        clock.settle = () => rig.settle();
        return rig;
    }

    config(over: Record<string, string | undefined> = {}): EngineConfig {
        const config = readConfig({
            COND_ENGINE_SEND: 'simulation', SJ_PRODUCTION: 'false', COND_ENGINE_TOKEN: TOKEN, COND_ENGINE_SIDECAR_URL: this.sidecar.url,
            PORT: String(this.sidecar.port), COND_STATE_DIR: this.stateDir, ...this.options.env, ...over,
        });
        return config;
    }

    /** 啟動一個引擎，並等到開始收行情。running: false 時只啟動、不等待 */
    async boot(over: { core?: Core; env?: Record<string, string | undefined>; sendDelayMs?: number; running?: boolean; onWebLost?: () => void } = {}): Promise<Engine> {
        const engine = new Engine({
            config: this.config(over.env), core: over.core ?? this.options.core ?? realCore, clock: this.clock,
            log: createLogger(line => this.logs.push(line), () => this.clock.now()),
            sendDelayMs: over.sendDelayMs ?? this.options.sendDelayMs ?? 0, takeoverSettleMs: 0, onWebLost: over.onWebLost,
        });
        this.engine = engine;
        this.engines.push(engine);
        await engine.start();
        if (over.running === false || !engine.host.writable) return engine;
        await this.until(() => engine.ready && this.sidecar.streamCount > 0);
        // 第一輪核對與補訂後的再次核對
        await this.clock.advance(1_000);
        await this.clock.advance(1_000);
        return engine;
    }

    /** 模擬當機：不做任何收尾。計時器與連線必須停掉，但不寫入任何東西 */
    kill(engine = this.engine): void { engine.stop(); }

    async serve(): Promise<void> {
        this.api = new ApiServer(this.engine);
        this.port = await this.api.listen('127.0.0.1', 0);
    }

    async close(): Promise<void> {
        for (const e of this.engines) e.stop();
        await this.api?.close();
        await this.sidecar.close();
        fs.rmSync(this.stateDir, { recursive: true, force: true });
    }

    // ───────── 等待 ─────────

    /** 等到沒有進行中的請求（被 hold 住的除外） */
    async settle(): Promise<void> {
        for (let quiet = 0, turns = 0; quiet < 6 && turns < 20_000; turns++) {
            await new Promise(resolve => { setImmediate(resolve); });
            quiet = this.engines.reduce((n, e) => n + e.http.pending, 0) <= this.sidecar.held + this.unanswered ? quiet + 1 : 0;
        }
    }
    /** 假 sidecar 故意不回應的請求數 */
    unanswered = 0;

    async until(condition: () => boolean, ms = 5_000): Promise<void> {
        const deadline = Date.now() + ms;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error('等待逾時');
            await new Promise(resolve => { setTimeout(resolve, 1); });
        }
    }

    // ───────── 操作 ─────────

    /** 不經 HTTP 直接啟用條件 */
    async arm(input: PlanInput): Promise<Plan> {
        const { Service } = await import('../server/service');
        const service = new Service(this.engine);
        const draft = await service.draft({ requestId: `r${Math.random().toString(36).slice(2)}`, plans: [input], group: 'none', replaces: null });
        const { planIds } = await service.arm(draft.draftId, { digest: draft.digest, acknowledged: draft.previews.flatMap(p => p.warnings) });
        await this.until(() => this.sidecar.subscriptions.has(`${input.contract.code}|Tick`));
        await this.clock.advance(1_000);
        return this.plan(planIds[0]!);
    }

    plan(id: string): Plan { return this.engine.host.engine.plans[id]!; }
    intents(planId?: string): SendIntent[] {
        return Object.values(this.engine.host.engine.intents).filter(i => !planId || i.planId === planId);
    }
    hold(code: string, shares: number): void {
        this.sidecar.positions = [...this.sidecar.positions.filter(p => p.code !== code),
            { id: 1, code, direction: 'Buy', quantity: shares, price: 950, last_price: 1_000, pnl: 0, yd_quantity: shares, cond: 'Cash' }];
    }

    /** 推一筆成交並等引擎收到 */
    async trade(code: string, price: number, over: Record<string, unknown> = {}): Promise<void> {
        const before = this.engine.feed.health().find(h => h.contract.code === code && h.channel === 'Tick')?.lastEventAt ?? 0;
        await this.clock.advance(1);
        if (!this.sidecar.tick(code, price, quoteTime(this.clock.now()), over)) throw new Error(`${code} 沒有訂閱`);
        await this.until(() => (this.engine.feed.health().find(h => h.contract.code === code && h.channel === 'Tick')?.lastEventAt ?? 0) > before);
        await this.settle();
    }

    call(method: string, target: string, options: { body?: unknown; headers?: Record<string, string>; raw?: string } = {}): Promise<Reply> {
        const text = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
        const headers: Record<string, string> = {
            Host: 'localhost:8080', 'X-Cond-Engine-Token': TOKEN,
            ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) }),
            ...options.headers,
        };
        for (const [key, value] of Object.entries(headers)) if (value === '') delete headers[key];
        return new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: this.port, method, path: target, headers, agent: false }, res => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => {
                    const body = Buffer.concat(chunks).toString('utf8');
                    this.responses.push(body);
                    resolve({ status: res.statusCode ?? 0, json: body ? JSON.parse(body) as Reply['json'] : {}, headers: res.headers, text: body });
                });
            });
            req.on('error', reject);
            req.end(text);
        });
    }
}

/** 測試用的最小條件：到價送出一張 */
export function priceInput(over: { accountKey: string; code?: string; mode?: 'touchLte' | 'touchGte'; price?: number; intent?: 'entry' | 'exit'; quantity?: number; onFire?: 'send' | 'ask' }): PlanInput {
    const contract = { securityType: 'STK' as const, exchange: 'TSE', code: over.code ?? '2330', targetCode: null, name: '' };
    const intent = over.intent ?? 'exit';
    return {
        accountKey: over.accountKey, contract,
        rule: { all: [{ id: 'a', kind: 'price', contract, params: { mode: over.mode ?? 'touchLte', price: over.price ?? 950 }, latchSec: 0 }] },
        onFire: over.onFire ?? 'send',
        action: {
            side: intent === 'exit' ? 'Sell' : 'Buy', intent, lot: 'Common', quantity: over.quantity ?? 1, cond: 'Cash', daytradeShort: false,
            price: { kind: 'limitOffset', base: 'last', ticks: 0 }, tif: 'ROD', guard: { min: null, max: null },
        },
        validity: { kind: 'today' }, protect: null, note: '',
    };
}
