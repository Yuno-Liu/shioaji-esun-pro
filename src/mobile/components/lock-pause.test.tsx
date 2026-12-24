// 鎖單時伺服器條件單的暫停結果：狀態列膠囊、解除鎖單面板、帳戶頁風控卡；從未連上引擎時畫面與原本相同
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LockPauseState } from '../../cond/client/risk-lease';

const m = vi.hoisted(() => ({ locked: true, pause: { phase: 'idle' } as unknown, seen: false, set: vi.fn() }));

vi.mock('../../cond/client/risk-lease', async original => ({ ...await original<typeof import('../../cond/client/risk-lease')>(), useLockPause: () => m.pause }));
vi.mock('../../cond/client/engine-link', async original => ({ ...await original<typeof import('../../cond/client/engine-link')>(), engineSeen: () => m.seen }));
vi.mock('../../lib/risk', () => ({ setRiskSettings: m.set, useRiskSettings: () => ({ locked: m.locked, enabled: false, maxQty: 0, maxDailyLoss: 0 }) }));
vi.mock('./account/risk-loss-now', () => ({ RiskLossNow: () => null }));
vi.mock('../../lib/privacy', () => ({ usePrivacyMode: () => false, usePrivacyMoney: () => false }));
vi.mock('../../lib/account-store', () => ({ useAccounts: () => ({ loaded: true, selectedStock: null, selectedFutures: null }) }));
vi.mock('../../lib/contracts-cache', () => ({ useContract: () => undefined }));
vi.mock('../../lib/esun/stream', () => ({ getEsunStreamStatus: () => 'idle' }));
vi.mock('../../lib/order-route', () => ({ routeEnvText: () => '模擬' }));
vi.mock('../../lib/stream', () => ({ getLastHeartbeat: () => 0, streamConnectionEpoch: () => 1 }));
const NO_NOTICES: never[] = [];
vi.mock('../../lib/trade', () => ({ isFuturesContract: () => false, getNoticeLog: () => NO_NOTICES, subscribeNoticeLog: () => () => undefined }));
vi.mock('../../hooks/use-stream', () => ({ useStreamStatus: () => 'live' }));
vi.mock('../hooks/use-resume-gate', () => ({
    useResumeGate: () => ({ state: 'ready', since: 0, checks: null, staleAcknowledged: false, resumeSeq: 0, message: null }),
}));
vi.mock('../lib/resume-gate-runtime', () => ({ acknowledgeStaleData: vi.fn(), retryResume: vi.fn() }));
vi.mock('../lib/mobile-store', () => ({ useMobileUi: () => ({ currentCode: null }) }));
vi.mock('./account-switch-sheet', () => ({ AccountSwitchSheet: () => null, mobileAccountLabel: () => '' }));
vi.mock('./route-badge', () => ({ useOrderRoute: () => null, routeTone: () => 'unknown' }));
vi.mock('./bottom-sheet', () => ({ BottomSheet: (p: { open: boolean; testId: string; children: ReactNode }) => (p.open ? createElement('div', { 'data-testid': p.testId }, p.children) : null) }));
vi.mock('./slide-to-confirm', () => ({ SlideToConfirm: () => null }));

import { RiskCard } from './account/risk-card';
import { StatusBar } from './status-bar';

let view: ReactTestRenderer | undefined;
const render = (component: () => ReactNode) => act(async () => { view = create(createElement(component)); });
const all = (id: string): ReactTestInstance[] => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => all(id)[0]!;
const textOf = (node: ReactTestInstance): string => node.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('');

const paused: LockPauseState = { phase: 'paused', paused: 3, alreadyDispatched: 1, at: 0 };
const failed = (known: boolean): LockPauseState => ({ phase: 'failed', known, attempts: 2, failure: { kind: 'unknownOutcome', cause: 'gateway', status: 502 } });

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.locked = true;
    m.pause = { phase: 'idle' };
    m.seen = false;
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('狀態列', () => {
    it('已暫停：解除鎖單面板列出筆數', async () => {
        m.pause = paused;
        await render(StatusBar);
        expect(textOf(one('status-risk'))).toBe('已鎖單');
        await act(async () => { one('status-risk').props.onClick(); });
        expect(textOf(one('status-server-pause'))).toBe('伺服器條件單已暫停 3 筆；另有 1 筆已在送出，請到委託頁查看');
        expect(textOf(one('risk-unlock-sheet'))).toContain('解除後不會自動恢復');
    });

    it('尚未暫停：膠囊加上「！」，無障礙名稱說明', async () => {
        m.pause = failed(true);
        await render(StatusBar);
        expect(textOf(one('status-risk'))).toBe('已鎖單！');
        expect(one('status-risk').props['aria-label']).toContain('伺服器條件單尚未暫停');
        await act(async () => { one('status-risk').props.onClick(); });
        expect(textOf(one('status-server-pause'))).toBe('伺服器條件單尚未暫停，請檢查連線');
    });

    it('引擎的暫停已在別處解除：膠囊加上「！」，不可說已暫停', async () => {
        m.pause = { phase: 'resumed', at: 0 };
        await render(StatusBar);
        expect(textOf(one('status-risk'))).toBe('已鎖單！');
        expect(one('status-risk').props['aria-label']).toContain('伺服器條件單目前沒有暫停');
        await act(async () => { one('status-risk').props.onClick(); });
        expect(textOf(one('status-server-pause'))).toContain('目前沒有暫停');
    });

    it('從未連上引擎：膠囊與面板都沒有結果文字', async () => {
        for (const state of [failed(false), { phase: 'pausing', known: false }, { phase: 'idle' }] as LockPauseState[]) {
            m.pause = state;
            await render(StatusBar);
            expect(textOf(one('status-risk'))).toBe('已鎖單');
            expect(one('status-risk').props['aria-label']).toBe('已鎖單，點擊解除');
            await act(async () => { one('status-risk').props.onClick(); });
            expect(all('status-server-pause')).toHaveLength(0);
            await act(async () => view?.unmount());
        }
    });
});

describe('帳戶頁風控卡', () => {
    it('顯示暫停結果；未鎖單時不顯示', async () => {
        m.pause = paused;
        await render(RiskCard);
        expect(textOf(one('risk-server-pause'))).toContain('伺服器條件單已暫停 3 筆');
        await act(async () => view?.unmount());
        m.locked = false;
        await render(RiskCard);
        expect(all('risk-server-pause')).toHaveLength(0);
    });

    it('從未連上引擎：沒有結果文字，虧損上限的說明不變；連上過才說明不影響伺服器條件單', async () => {
        m.pause = failed(false);
        await render(RiskCard);
        expect(all('risk-server-pause')).toHaveLength(0);
        expect(textOf(one('account-risk'))).not.toContain('不影響伺服器條件單');
        await act(async () => view?.unmount());
        m.seen = true;
        await render(RiskCard);
        expect(textOf(one('account-risk'))).toContain('達上限後封鎖新單，不影響伺服器條件單');
    });
});
