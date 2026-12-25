// 帳戶 › 連線：伺服器未連線提示（上游 #384 移植）。黏著判斷與狀態列面板共用 lib/server-down-hint.ts：
// 狀態列先看到 down，之後才開啟帳戶頁、串流重連中，也要顯示；LIVE 消失；從未 down 過的 connecting 不顯示；提示內沒有按鈕（S1）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    health: null as Record<string, unknown> | null,
    stream: 'live' as 'live' | 'connecting' | 'down' | 'stale',
}));
vi.mock('../../../hooks/use-stream', () => ({ useStreamStatus: () => m.stream }));
vi.mock('../../../lib/esun', () => ({
    isEsunAccount: () => false,
    esunTradeService: {
        subscribe: () => () => undefined,
        getBridgeHealth: () => m.health,
        refreshHealth: async () => null,
    },
    bridgeBase: () => '',
    HttpEsunDriver: class { health = async () => { throw Object.assign(new Error('x'), { status: 502 }); }; },
}));
vi.mock('../../../lib/esun/stream', () => ({ getEsunStreamStatus: () => 'idle', ensureEsunOrderStream: () => undefined, onEsunStreamSignal: () => () => undefined }));
vi.mock('../../../lib/stream', () => ({ getLastHeartbeat: () => 0, streamConnectionEpoch: () => 1 }));
vi.mock('../../lib/esun-reconnect', () => ({ getEsunReconnectState: () => ({ running: false }) }));
vi.mock('../../lib/trading-activity', () => ({ getEnvSwitch: () => null }));
vi.mock('./env-switch-section', () => ({ EnvSwitchSection: () => createElement('div', { 'data-testid': 'stub-env-switch' }) }));
vi.mock('./esun-reconnect-section', () => ({ EsunReconnectSection: () => null }));

import { getEsunLink, resetEsunLinkForTest } from '../../lib/esun-link';
import { trackServerLost } from '../../lib/server-down-hint';
import { ConnectionCard } from './connection-card';

let view: ReactTestRenderer | undefined;
const render = async () => { await act(async () => { view = create(createElement(ConnectionCard)); }); };
const rerender = async () => { await act(async () => { view!.update(createElement(ConnectionCard)); }); };
const hint = (): ReactTestInstance[] => view!.root.findAll(n => n.props['data-testid'] === 'conn-server-down' && typeof n.type === 'string');
const textOf = (node: ReactTestInstance): string => node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.stream = 'live';
    m.health = null;
    resetEsunLinkForTest();
    vi.stubGlobal('fetch', async () => ({ ok: false }));
    trackServerLost('live');
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('帳戶 › 連線：玉山連線已停止', () => {
    const byId = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');

    it('開啟頁面只看到一次還不說停止；按「重新檢查玉山」就說明並可開啟「怎麼恢復」，不顯示最後一次的「已登入」', async () => {
        m.health = { configured: true, loggedIn: true, environment: 'PRODUCTION', wsConnected: true };
        vi.stubGlobal('fetch', async () => ({ ok: true }));
        await render();
        expect(byId('conn-esun-issue')).toHaveLength(0);
        const recheck = view!.root.findAll(n => n.type === 'button' && textOf(n) === '重新檢查玉山')[0]!;
        await act(async () => { recheck.props.onClick(); });
        expect(textOf(byId('conn-esun-issue')[0]!)).toContain('玉山連線已停止');
        expect(byId('conn-esun')).toHaveLength(0);
        await act(async () => { byId('conn-esun-help')[0]!.props.onClick(); });
        expect(getEsunLink().helpOpen).toBe(true);
    });

    it('網頁伺服器本身沒有回應：不說玉山停了', async () => {
        await render();
        expect(byId('conn-esun-issue')).toHaveLength(0);
    });
});

describe('帳戶 › 連線：伺服器未連線提示', () => {
    it('down 顯示（Docker 用語、role=status、無按鈕）→ connecting 維持 → LIVE 消失', async () => {
        m.stream = 'down';
        await render();
        expect(hint()).toHaveLength(1);
        expect(hint()[0]!.props.role).toBe('status');
        const text = textOf(hint()[0]!);
        expect(text).toContain('伺服器未連線。');
        expect(text).toContain('SJ_PRODUCTION');
        expect(text).toContain('docker compose up -d');
        expect(hint()[0]!.findAll(n => n.type === 'button' || n.type === 'a')).toHaveLength(0);
        m.stream = 'connecting';
        await rerender();
        expect(hint()).toHaveLength(1);
        m.stream = 'live';
        await rerender();
        expect(hint()).toHaveLength(0);
    });

    it('別處（狀態列）先看到 down，之後才掛載、串流重連中：仍顯示', async () => {
        trackServerLost('down');
        m.stream = 'connecting';
        await render();
        expect(hint()).toHaveLength(1);
    });

    it('從未 down 過的 connecting 不顯示；交易環境區塊照常掛載', async () => {
        m.stream = 'connecting';
        await render();
        expect(hint()).toHaveLength(0);
        expect(view!.root.findAll(n => n.props['data-testid'] === 'stub-env-switch')).toHaveLength(1);
    });
});
