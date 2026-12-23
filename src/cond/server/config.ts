// src/cond/server/config.ts — fork：環境變數（docs/fork/conditional-orders.md §2.2）。

import { DEFAULT_LIMITS, type Limits, type SendMode } from '../core/model';

export interface EngineConfig {
    send: SendMode;
    /** 只有完全等於 'false' 才允許送單，所以保留原字串 */
    sjProduction: string | undefined;
    token: string | null;
    sidecarUrl: string;
    webHealthUrl: string;
    host: string;
    port: number;
    stateDir: string;
    exposure: { bind: 'loopback' | 'network'; basicAuth: boolean };
    serverNames: string[];
    limits: Limits;
    version: string;
}

export const ENGINE_HOST = '127.0.0.1';
export const ENGINE_PORT = 8091;

const LOOPBACK = /^(127(?:\.\d{1,3}){3}|localhost|::1|\[::1\])$/i;

/** lotsPerOrder → COND_LIMIT_LOTS_PER_ORDER */
export const limitEnvName = (key: string): string => `COND_LIMIT_${key.replace(/[A-Z]/g, c => `_${c}`).toUpperCase()}`;

function readLimits(env: NodeJS.ProcessEnv): Limits {
    const limits = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
        const raw = env[limitEnvName(key)]?.trim();
        if (!raw) continue;
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || (key !== 'entryGuardPct' && !Number.isInteger(value))) {
            throw new Error(`${limitEnvName(key)} 不是有效的數字`);
        }
        limits[key] = value;
    }
    return limits;
}

export function readConfig(env: NodeJS.ProcessEnv): EngineConfig {
    const send = env.COND_ENGINE_SEND?.trim() || 'off';
    if (send !== 'off' && send !== 'simulation') throw new Error('COND_ENGINE_SEND 只接受 off 或 simulation');
    const sidecarUrl = (env.COND_ENGINE_SIDECAR_URL?.trim() || 'http://127.0.0.1:21322').replace(/\/+$/, '');
    if (new URL(sidecarUrl).protocol !== 'http:') throw new Error('COND_ENGINE_SIDECAR_URL 只接受 http');
    const webPort = Number(env.PORT?.trim() || 8080);
    if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) throw new Error('PORT 不正確');
    const bind = env.WEB_BIND?.trim() || '127.0.0.1';
    return {
        send,
        sjProduction: env.SJ_PRODUCTION,
        token: env.COND_ENGINE_TOKEN?.trim() || null,
        sidecarUrl,
        webHealthUrl: `http://127.0.0.1:${webPort}/healthz`,
        host: ENGINE_HOST,
        port: ENGINE_PORT,
        stateDir: env.COND_STATE_DIR?.trim() || '/app/state',
        exposure: {
            bind: LOOPBACK.test(bind) ? 'loopback' : 'network',
            // 與 nginx 相同：off 以外的值是 realm 名稱，表示有密碼
            basicAuth: !['', 'off'].includes((env.WEB_BASIC_AUTH ?? '').trim().toLowerCase()),
        },
        serverNames: (env.WEB_SERVER_NAMES ?? '').split(/[\s,]+/).map(s => s.toLowerCase()).filter(Boolean),
        limits: readLimits(env),
        version: env.COND_ENGINE_VERSION?.trim() || 'dev',
    };
}

export const exposureWritable = (e: EngineConfig['exposure']): boolean => e.bind === 'loopback' || e.basicAuth;
