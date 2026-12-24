// src/mobile/styles/price-alert.css.ts — 到價提醒面板（只由延遲載入的 chunk 引用，不進首屏）
// 觸控目標 ≥ TOUCH_MIN；按鈕與文字都可折行，360px 寬＋最大字級不溢出。
import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { focusRing, pressable } from './primitives.css';
import { sj } from './theme-vars.css';
import { RADIUS, SPACE, TOUCH_MIN } from './tokens';
import { NUMERIC, TEXT } from './typography.css';

const wrap = { minWidth: 0, overflowWrap: 'anywhere' } as const;

export const sheet = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s4, minWidth: 0 });
/** 「再設一次」時由程式移入焦點，不畫外框 */
export const formArea = style({ minWidth: 0, outline: 'none' });
export const form = style({
    display: 'flex', flexDirection: 'column', gap: SPACE.s3, padding: SPACE.s3, borderRadius: RADIUS.lg,
    border: `1px solid ${vars.color.border}`, background: sj.groupedBg, minWidth: 0,
});
export const heading = style({ margin: 0, ...TEXT.headline, color: vars.color.foreground, ...wrap });
export const now = style({ margin: 0, ...TEXT.subhead, ...NUMERIC, color: vars.color.mutedForeground, ...wrap });
export const sentence = style({ margin: 0, ...TEXT.body, ...NUMERIC, fontWeight: 600, color: vars.color.foreground, ...wrap });
export const problem = style({ margin: 0, ...TEXT.body, color: vars.color.foreground, ...wrap });

export const list = style({ listStyle: 'none', margin: 0, padding: 0, minWidth: 0 });
globalStyle(`${list} > li + li`, { borderTop: `1px solid ${vars.color.border}` });
export const item = style({ display: 'flex', flexDirection: 'column', padding: `${SPACE.s2} 0`, minWidth: 0 });
export const itemName = style([pressable, focusRing, {
    display: 'flex', alignItems: 'center', minHeight: TOUCH_MIN, margin: 0, padding: 0, border: 0, background: 'transparent',
    ...TEXT.headline, color: vars.color.foreground, textAlign: 'left', cursor: 'pointer', touchAction: 'manipulation', ...wrap,
}]);
export const condition = style({ margin: 0, ...TEXT.body, ...NUMERIC, color: vars.color.foreground, ...wrap });
export const state = style({ margin: 0, ...TEXT.subhead, ...NUMERIC, color: vars.color.mutedForeground, ...wrap });
/** 現在沒有完整在提醒：字色加深 */
export const stateWarn = style([state, { color: vars.color.foreground, fontWeight: 600 }]);
export const actions = style({ display: 'flex', flexWrap: 'wrap', gap: SPACE.s2, marginTop: SPACE.s2, minWidth: 0 });
