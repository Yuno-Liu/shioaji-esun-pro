// 帳戶頁「診斷」：來源、UA、建置版本可長按選取複製（M-PLAT-6：全域 user-select: none 的例外 .selectable）
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteContractRefreshFailure } from '../../../lib/contract-refresh-log';
import { SELECTABLE } from '../../styles/layout.css';
import { DiagnosticsCard } from './diagnostics-card';

let view: ReactTestRenderer | undefined;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)' });
    vi.stubGlobal('location', { origin: 'https://trade.example.ts.net' });
});
afterEach(async () => {
    await act(async () => view?.unmount());
    view = undefined;
    vi.unstubAllGlobals();
});

const classesOf = (testId: string) => {
    const node = view!.root.find(n => typeof n.type === 'string' && n.props['data-testid'] === testId);
    return String(node.props.className).split(' ');
};

describe('DiagnosticsCard', () => {
    it('origin, build version and UA values carry the selectable class', async () => {
        await act(async () => { view = create(createElement(DiagnosticsCard)); });
        const out = JSON.stringify(view!.toJSON());
        expect(out).toContain('https://trade.example.ts.net');
        expect(out).toContain('iPhone OS 17_5');
        for (const id of ['diag-origin', 'diag-build', 'diag-ua']) expect(classesOf(id)).toContain(SELECTABLE);
    });

    it('商品重讀失敗：沒有紀錄不顯示；有紀錄時列出時間、視窗與原因（可選取），不含商品代碼與帳號', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await act(async () => { view = create(createElement(DiagnosticsCard)); });
        expect(view!.root.findAll(n => n.props['data-testid'] === 'diag-contract-refresh')).toHaveLength(0);
        await act(async () => view!.unmount());
        noteContractRefreshFailure('type=STK status=500 error=ApiError');
        await act(async () => { view = create(createElement(DiagnosticsCard)); });
        const log = view!.root.find(n => n.type === 'dd' && n.props['data-testid'] === 'diag-contract-refresh').children.join('');
        // 整行只有固定欄位：多出任何內容（代碼、帳號）都不符合
        expect(log.split('\n')[1]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z window=\w+ type=STK status=500 error=ApiError$/);
        expect(log.split('\n')).toHaveLength(2);
        expect(classesOf('diag-contract-refresh')).toContain(SELECTABLE);
        vi.restoreAllMocks();
    });
});
