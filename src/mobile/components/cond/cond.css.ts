// src/mobile/components/cond/cond.css.ts — 條件單清單、詳細、建立面板（只由延遲載入的 chunk 引用，不進首屏）
// 尺寸、字級、顏色沿用 tokens／typography／theme-vars；觸控目標 ≥ TOUCH_MIN；320px 寬不溢出（grid 欄一律 minmax(0,1fr)、文字可折行）。
import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../../../theme.css';
import { focusRing, pressable } from '../../styles/primitives.css';
import { sj } from '../../styles/theme-vars.css';
import { INPUT_FONT_SIZE, MORE_CONTRAST, RADIUS, SAFE_LEFT, SAFE_RIGHT, SPACE, TOUCH_MIN } from '../../styles/tokens';
import { NUM, NUMERIC, TEXT } from '../../styles/typography.css';

const INSET_L = `calc(${SPACE.s4} + ${SAFE_LEFT})`;
const INSET_R = `calc(${SPACE.s4} + ${SAFE_RIGHT})`;
const wrap = { minWidth: 0, overflowWrap: 'anywhere' } as const;

/** 分組型表面：淺色是灰底白卡（同持倉頁）；抵銷委託頁容器的下內距，灰底延伸到頁尾 */
export const page = style({
    flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: SPACE.s4, minWidth: 0,
    marginBottom: `calc(-1 * ${SPACE.s6})`, paddingBottom: SPACE.s6, background: vars.color.background,
});
export const inset = style({ paddingLeft: INSET_L, paddingRight: INSET_R, display: 'flex', flexDirection: 'column', gap: SPACE.s2, minWidth: 0 });

/** 頂部固定列：狀態、環境、全部暫停（實心底，內容從下方捲過） */
export const engineBar = style({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACE.s2,
    padding: `${SPACE.s1} ${INSET_R} ${SPACE.s1} ${INSET_L}`,
    background: vars.color.panel,
    borderBottom: `1px solid ${vars.color.border}`,
    minWidth: 0,
});
export const engineState = style({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: `0 ${SPACE.s2}`, ...wrap, ...TEXT.subhead, fontWeight: 600, color: vars.color.foreground });
const dotBase = style({ flex: '0 0 auto', width: '0.5rem', height: '0.5rem', borderRadius: RADIUS.pill });
export const dot = styleVariants({
    ok: [dotBase, { background: vars.color.ok }],
    warn: [dotBase, { background: vars.color.warning }],
    danger: [dotBase, { background: vars.color.danger }],
});
export const envTag = style({
    padding: `0 ${SPACE.s2}`, borderRadius: RADIUS.pill, border: `1px solid ${vars.color.borderBright}`,
    ...TEXT.footnote, fontWeight: 600, color: vars.color.foreground, whiteSpace: 'nowrap',
});

const buttonBase = style([pressable, focusRing, {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    minHeight: TOUCH_MIN, minWidth: TOUCH_MIN, margin: 0, padding: `0 ${SPACE.s3}`, boxSizing: 'border-box',
    borderRadius: RADIUS.md, border: `1px solid ${vars.color.borderBright}`, background: sj.elevatedBg, color: vars.color.foreground,
    ...TEXT.callout, fontWeight: 600, textDecoration: 'none', cursor: 'pointer', touchAction: 'manipulation',
    selectors: { '&:disabled': { opacity: 0.45, cursor: 'default' } },
}]);
export const button = styleVariants({
    plain: [buttonBase],
    primary: [buttonBase, { background: vars.color.accent, borderColor: 'transparent', color: vars.color.accentForeground }],
    danger: [buttonBase, { borderColor: vars.color.danger }],
    text: [buttonBase, { border: 'none', background: 'transparent', color: vars.color.accent }],
});
export const buttonRow = style({ display: 'flex', flexWrap: 'wrap', gap: SPACE.s2, minWidth: 0 });
globalStyle(`${buttonRow} > *`, { flex: '1 1 6.5rem' });
export const noShrink = style({ flex: '0 0 auto' });

// ---- 清單 ----

export const plan = style([focusRing, {
    display: 'flex', flexDirection: 'column', gap: '0.125rem', width: '100%', minHeight: TOUCH_MIN, margin: 0,
    padding: `0.6875rem ${SPACE.s4}`, boxSizing: 'border-box', border: 'none', background: 'transparent',
    color: vars.color.foreground, textAlign: 'left', cursor: 'pointer', touchAction: 'manipulation', ...wrap,
}]);
export const planTop = style({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: SPACE.s2, minWidth: 0 });
export const planName = style({ ...TEXT.headline, ...wrap });
export const planStatus = style({ flex: '0 1 auto', ...TEXT.footnote, fontWeight: 600, textAlign: 'right' });
export const sub = style({ ...TEXT.subhead, color: vars.color.mutedForeground, ...wrap });
export const strong = style({ ...TEXT.subhead, fontWeight: 600, color: vars.color.foreground, ...wrap });
export const list = style({ listStyle: 'none', margin: 0, padding: 0, minWidth: 0 });
globalStyle(`${list} > li + li`, { borderTop: `1px solid ${vars.color.border}` });
export const item = style({ margin: 0, display: 'flex', flexDirection: 'column', gap: SPACE.s2, padding: `0.6875rem ${SPACE.s4}`, minWidth: 0 });
export const itemRow = style({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: SPACE.s3, minWidth: 0 });
export const itemValue = style({ flex: '0 1 auto', ...NUM.numSm, ...NUMERIC, fontWeight: 600, textAlign: 'right', color: vars.color.foreground, ...wrap });
export const foot = style({ margin: 0, padding: `0 ${INSET_R} 0 ${INSET_L}`, ...TEXT.footnote, color: vars.color.mutedForeground });

// ---- 面板 ----

export const sheet = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s4, minWidth: 0 });
globalStyle(`${sheet} section`, { marginLeft: 0, marginRight: 0 });
export const stack = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s2, minWidth: 0 });
export const text = style({ margin: 0, ...TEXT.body, color: vars.color.foreground, ...wrap });
export const note = style({ margin: 0, ...TEXT.subhead, color: vars.color.mutedForeground, ...wrap });
export const noteTitle = style({ display: 'block', fontWeight: 600 });
export const sentence = style({ margin: 0, padding: SPACE.s4, ...TEXT.headline, ...wrap });
export const stepTitle = style({ margin: 0, ...TEXT.headline, color: vars.color.foreground, outline: 'none' });
export const heading = style({ margin: 0, ...TEXT.subhead, fontWeight: 600, color: vars.color.foreground });

/** 選項卡：標題＋一句說明 */
export const option = style([pressable, focusRing, {
    display: 'flex', flexDirection: 'column', gap: '0.125rem', width: '100%', minHeight: TOUCH_MIN, margin: 0, padding: `${SPACE.s3} ${SPACE.s4}`,
    boxSizing: 'border-box', borderRadius: RADIUS.lg, border: `1px solid ${vars.color.borderBright}`, background: sj.groupedBg,
    color: vars.color.foreground, textAlign: 'left', cursor: 'pointer', touchAction: 'manipulation', ...wrap,
    selectors: {
        '&[aria-pressed="true"]': { borderColor: vars.color.accent, boxShadow: `inset 0 0 0 1px ${vars.color.accent}` },
        '&:disabled': { opacity: 0.45, cursor: 'default' },
    },
}]);
export const optionTitle = style({ ...TEXT.headline });

export const card = style({
    display: 'flex', flexDirection: 'column', gap: SPACE.s3, padding: SPACE.s3, borderRadius: RADIUS.lg, border: `1px solid ${vars.color.border}`, background: sj.groupedBg, minWidth: 0,
    '@media': { [MORE_CONTRAST]: { boxShadow: `inset 0 0 0 1px ${vars.color.borderBright}` } },
});
export const cardHead = style({ display: 'flex', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACE.s2, minWidth: 0 });
export const field = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s1_5, minWidth: 0 });
export const label = style({ ...TEXT.subhead, fontWeight: 600, color: vars.color.foreground });
export const problem = style({ margin: 0, ...TEXT.footnote, fontWeight: 600, color: vars.color.foreground, ...wrap });
export const problemMark = style({ color: vars.color.warning });
export const input = style([focusRing, {
    display: 'block', width: '100%', minWidth: 0, height: TOUCH_MIN, margin: 0, padding: `0 ${SPACE.s3}`, boxSizing: 'border-box',
    borderRadius: RADIUS.md, border: `1px solid ${vars.color.borderBright}`, background: sj.islandBg, color: vars.color.foreground,
    fontFamily: 'inherit', fontSize: INPUT_FONT_SIZE, WebkitAppearance: 'none', appearance: 'none',
    selectors: { '&[aria-invalid="true"]': { borderColor: vars.color.warning } },
}]);
export const check = style({
    display: 'flex', alignItems: 'center', gap: SPACE.s3, minHeight: TOUCH_MIN, padding: `${SPACE.s2} ${SPACE.s4}`, boxSizing: 'border-box',
    ...TEXT.body, color: vars.color.foreground, cursor: 'pointer', ...wrap,
});
export const checkbox = style([focusRing, { flex: '0 0 auto', width: '1.5rem', height: '1.5rem', margin: 0, accentColor: vars.color.accent }]);
export const divider = style({ borderTop: `1px solid ${vars.color.border}` });
