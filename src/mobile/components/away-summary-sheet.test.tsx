// 離開期間的清單：多筆先列出、點一筆開那筆的明細；一筆直接開明細；遮蔽金額時數量遮蔽
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ priv: false, detail: null as string | null, closeDetail: () => undefined as void }));
vi.mock('../../lib/privacy', () => ({ maskMoney: (t: string, on: boolean) => (on ? '•••••' : t), usePrivacyMoney: () => m.priv, secretMoney: (t: string) => t }));
vi.mock('./bottom-sheet', () => ({ BottomSheet: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? createElement('div', { 'data-testid': 'sheet' }, children) : null) }));
vi.mock('./order-detail-sheet', () => ({ OrderDetailSheet: ({ tradeId, onClose }: { tradeId: string | null; onClose: () => void }) => { m.detail = tradeId; m.closeDetail = onClose; return null; } }));

import type { AwayItem } from '../lib/away-notice';
import { AwaySummarySheet } from './away-summary-sheet';

const item = (tradeId: string, quantity = 37): AwayItem => ({ tradeId, kind: 'filled', code: '2330', name: '台積電', side: '買進', quantity, unit: '張', partial: false });
let view: ReactTestRenderer;
const onClose = vi.fn();
const el = (items: AwayItem[] | null) => createElement(AwaySummarySheet, { view: items && { items }, onClose });
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));

beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); m.priv = false; m.detail = null; onClose.mockClear(); });
afterEach(async () => { await act(async () => view.unmount()); vi.unstubAllGlobals(); });

it('多筆：點一筆開那筆，關掉明細回到清單', async () => {
    await act(async () => { view = create(el([item('a'), item('b')])); });
    expect(m.detail).toBeNull();
    // 代碼放在可換行的副標，長名稱不會把它截掉
    expect(text(view.root)).toContain('2330 · 買進成交 37 張');
    const buttons = view.root.findAllByType('button');
    expect(buttons).toHaveLength(2);
    await act(async () => { buttons[1]!.props.onClick(); });
    expect(m.detail).toBe('b');
    await act(async () => { m.closeDetail(); });
    expect(m.detail).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
});

it('一筆：直接開明細，關掉就結束', async () => {
    await act(async () => { view = create(el([item('a')])); });
    expect(m.detail).toBe('a');
    expect(view.root.findAll(n => n.props['data-testid'] === 'sheet')).toHaveLength(0);
    m.closeDetail();
    expect(onClose).toHaveBeenCalledTimes(1);
});

it('遮蔽金額：看不到數量', async () => {
    m.priv = true;
    await act(async () => { view = create(el([item('a'), item('b')])); });
    expect(text(view.root)).not.toContain('37');
    expect(text(view.root)).toContain('•••••');
});
