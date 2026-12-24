// 交易頁、持倉頁、平倉說明的條件單入口：沒有伺服器時完全不顯示；帶入的商品、方向、帳戶；不能設定的原因
import { createElement, type ReactElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { condAccountKey } from '../../../cond/client/account-key';
import { noteEngineAbsent, noteEngineContact, resetEngineLinkForTest } from '../../../cond/client/engine-link';
import type { AccountedPosition } from '../../../lib/types/portfolio';
import { CondCloseNote, CondPositionButton, CondTradeEntry } from './cond-entry';
import { getCondWizardRequest, publishCondLink, resetCondLinkForTest } from './cond-link';
import { INFO, REF } from './cond-test-data';

const account = { account_type: 'S', broker_id: '9A95', account_id: '0123456' };
const position = (over: object = {}) => ({ id: 1, code: '2330', direction: 'Buy', quantity: 3000, price: 900, last_price: 1000, pnl: 0, cond: 'Cash', account, ...over }) as unknown as AccountedPosition;
let tree: ReactTestRenderer;
const render = (el: ReactElement) => act(async () => { tree = create(el); });
const all = (id: string) => tree.root.findAll(n => n.props['data-testid'] === id && typeof n.type === 'string');
const text = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(text).join(''));

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetEngineLinkForTest();
    resetCondLinkForTest();
});
afterEach(async () => {
    await act(async () => tree?.unmount());
    vi.unstubAllGlobals();
});
const entries = () => createElement('div', null,
    createElement(CondTradeEntry, { contract: INFO }),
    createElement(CondPositionButton, { p: position(), contract: INFO, className: '' }),
    createElement(CondCloseNote, { code: '2330' }));

it('沒有部署伺服器：三個入口都不顯示；連上後才出現', async () => {
    publishCondLink({ attention: 1, unknown: false, counts: { 2330: { watching: 2, other: 0 } } });
    await render(entries());
    expect(tree.root.findAll(n => typeof n.type === 'string')).toHaveLength(1);
    await act(async () => noteEngineContact());
    expect(all('trade-cond')).toHaveLength(1);
    expect(all('position-cond')).toHaveLength(1);
    expect(text(all('position-close-cond')[0]!)).toContain('有 2 個條件單監看中');
});

it('持倉：帶入商品、停損停利、帳戶 key', async () => {
    noteEngineContact();
    await render(entries());
    await act(async () => { all('position-cond')[0]!.props.onClick(); });
    expect(getCondWizardRequest()).toMatchObject({ contract: REF, purpose: 'exit', accountKey: condAccountKey(account), problem: null });
});

it.each([
    ['玉山', { account: { ...account, broker_id: '8840' } }, '玉山'],
    ['融資', { cond: 'MarginTrading' }, '現股'],
    ['放空', { direction: 'Sell' }, '現股'],
    ['不明帳戶', { account: undefined }, '哪個帳戶'],
])('持倉：%s 的說明', async (_, over, words) => {
    noteEngineContact();
    await render(createElement(CondPositionButton, { p: position(over), contract: INFO, className: '' }));
    await act(async () => { all('position-cond')[0]!.props.onClick(); });
    expect(getCondWizardRequest()!.problem).toContain(words);
});

it('交易頁：已有的筆數、期貨的說明、指數不顯示；狀態未知時不顯示舊筆數', async () => {
    noteEngineContact();
    publishCondLink({ attention: 0, unknown: false, counts: { 2330: { watching: 2, other: 0 } } });
    await render(entries());
    expect(text(all('trade-cond')[0]!)).toContain('2 個條件單監看中');
    await act(async () => publishCondLink({ attention: 0, unknown: false, counts: { 2330: { watching: 1, other: 2 } } }));
    for (const id of ['trade-cond', 'position-close-cond']) expect(text(all(id)[0]!)).toContain('1 個條件單監看中，另有 2 個沒有在監看');
    await act(async () => publishCondLink({ attention: 0, unknown: false, counts: { 2330: { watching: 0, other: 1 } } }));
    for (const id of ['trade-cond', 'position-close-cond']) {
        expect(text(all(id)[0]!)).toContain('1 個條件單沒有在監看');
        expect(text(all(id)[0]!)).not.toContain('監看中');
    }
    await act(async () => publishCondLink({ attention: 0, unknown: true, counts: { 2330: { watching: 2, other: 0 } } }));
    expect(text(all('trade-cond')[0]!)).not.toContain('個條件單');
    expect(text(all('trade-cond')[0]!)).toContain('目前狀態未知');
    expect(text(all('position-close-cond')[0]!)).toContain('不知道');
    await act(async () => tree.update(createElement(CondTradeEntry, { contract: { ...INFO, security_type: 'FUT' } })));
    await act(async () => { tree.root.findByType('button').props.onClick(); });
    expect(getCondWizardRequest()!.problem).toContain('還沒開放');
    await act(async () => tree.update(createElement(CondTradeEntry, { contract: { ...INFO, security_type: 'IND' } })));
    expect(tree.toJSON()).toBeNull();
    noteEngineAbsent();
});
