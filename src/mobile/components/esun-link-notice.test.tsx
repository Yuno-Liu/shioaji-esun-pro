// 玉山連線提醒列與說明面板：每種狀況的標題、步驟與可以按的鍵；導覽到帳戶頁；收起；恢復後的樣子。面板不登入、不切換、不下單（S1）。
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ navigate: vi.fn(), refreshHealth: vi.fn(async () => null), stopWatch: vi.fn() }));
vi.mock('../lib/hash-router', () => ({ navigate: m.navigate }));
vi.mock('../../lib/esun', () => ({
    bridgeBase: () => '',
    HttpEsunDriver: class { health = async () => { throw Object.assign(new Error('offline'), { status: 0 }); }; },
    esunTradeService: { subscribe: () => m.stopWatch, getBridgeHealth: () => null, refreshHealth: m.refreshHealth },
}));
vi.mock('../../lib/esun/stream', () => ({ ensureEsunOrderStream: vi.fn(), onEsunStreamSignal: () => () => undefined }));
vi.mock('../lib/esun-reconnect', () => ({ getEsunReconnectState: () => ({ running: false }) }));
vi.mock('../lib/trading-activity', () => ({ getEnvSwitch: () => null }));
vi.mock('./bottom-sheet', () => ({
    BottomSheet: ({ open, title, children, testId }: { open: boolean; title: string; children: unknown; testId: string }) =>
        (open ? createElement('div', { 'data-testid': testId, title }, children as never) : null),
}));

import { ENV_SECTION_ID, ESUN_RECONNECT_SECTION_ID, takeAccountJump } from '../lib/account-jump';
import { getEsunLink, resetEsunLinkForTest, type EsunLinkIssue } from '../lib/esun-link';
import { EsunLinkNotice } from './esun-link-notice';

const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));
let view: ReactTestRenderer | undefined;
const find = (id: string) => view!.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const one = (id: string) => find(id)[0]!;
const click = (id: string) => act(async () => { one(id).props.onClick(); });
const show = (issue: EsunLinkIssue | null, extra = {}) => act(async () => { resetEsunLinkForTest({ issue, ...extra }); });
const buttons = () => one('esun-link-sheet').findAll(n => n.type === 'button').map(n => n.props['data-testid'] as string);

beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    m.navigate.mockClear();
    m.refreshHealth.mockClear();
    resetEsunLinkForTest();
    await act(async () => { view = create(createElement(EsunLinkNotice)); });
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

describe('EsunLinkNotice', () => {
    it('shows nothing when all is well, but the live region is there', () => {
        expect(find('esun-link-strip')).toHaveLength(0);
        expect(one('esun-link-live').props.role).toBe('status');
        expect(find('esun-link-sheet')).toHaveLength(0);
    });

    it('stopped: says so, tells how to start it on the computer, and offers a re-check', async () => {
        await show('stopped', { checkedAt: Date.UTC(2026, 11, 25, 10, 0, 0) });
        expect(text(one('esun-link-open'))).toContain('玉山連線已停止');
        await click('esun-link-open');
        const body = text(one('esun-link-sheet'));
        expect(body).toContain('永豐不受影響');
        expect(body).toContain('shioaji-pro-esun-bridge');
        expect(body).toContain('docker compose start esun-bridge');
        expect(body).toContain('18:00:00 檢查過');
        expect(buttons()).toEqual(['esun-link-recheck']);
        await click('esun-link-recheck');
        expect(m.refreshHealth).toHaveBeenCalledTimes(1);
        // 手機沒有網路：不下結論，也不說狀況還在
        expect(text(one('esun-link-checked'))).toContain('這次沒有檢查成功');
        expect(getEsunLink().issue).toBe('stopped');
    });

    it('not logged in to production: explains and goes to the environment section', async () => {
        await show('not-production', { helpOpen: true, detail: '找不到憑證檔案：cert.p12' });
        expect(text(one('esun-link-open'))).toContain('玉山尚未登入正式環境');
        expect(text(one('esun-link-detail'))).toBe('玉山連線回報：找不到憑證檔案：cert.p12');
        expect(text(one('esun-link-live'))).toBe('玉山尚未登入正式環境'); // 只念標題
        expect(buttons()).toEqual(['esun-link-go-env', 'esun-link-recheck']);
        await click('esun-link-go-env');
        expect(m.navigate).toHaveBeenCalledWith({ name: 'account' });
        expect(takeAccountJump(ENV_SECTION_ID)).toBe(true);
        expect(find('esun-link-sheet')).toHaveLength(0);
    });

    it('production without a login: goes to the reconnect section; locked: only the desktop can help', async () => {
        await show('relogin', { helpOpen: true });
        await click('esun-link-go-reconnect');
        expect(takeAccountJump(ESUN_RECONNECT_SECTION_ID)).toBe(true);
        await show('locked', { helpOpen: true });
        expect(text(one('esun-link-steps'))).toContain('桌面版');
        expect(buttons()).toEqual(['esun-link-recheck']);
    });

    it('simulation: can be kept', async () => {
        await show('simulation', { helpOpen: true });
        expect(buttons()).toEqual(['esun-link-go-env', 'esun-link-keep-sim']);
        await click('esun-link-keep-sim');
        expect(getEsunLink()).toMatchObject({ issue: null, helpOpen: false });
    });

    it('the strip can be closed; an open sheet turns into "recovered"', async () => {
        await show('stopped');
        await click('esun-link-dismiss');
        expect(find('esun-link-strip')).toHaveLength(0);
        await show(null, { helpOpen: true });
        expect(text(one('esun-link-ok'))).toContain('已恢復');
        await click('esun-link-done');
        expect(find('esun-link-sheet')).toHaveLength(0);
    });
});
