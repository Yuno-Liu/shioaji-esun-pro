// src/mobile/styles/options.css.ts — 台指選擇權 T 字報價（設計規格 §7.9.2）
// - 三欄：買權｜履約價（固定寬）｜賣權。360 寬、字級 1.3 時一側約 136px，兩個價各一半，不橫向捲動。
// - 每列同高（用列高換算看得到哪些列），≥ TOUCH_MIN；整個買權或賣權是一顆按鈕。
// - 上方說明 sticky 在 main 頂端：不透明底、不模糊（§4.6）。
// - 即時的價是粗字，快照是細的淡字；中間另有文字（即時／讀取時間），不只靠顏色。
import { style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { sj } from './theme-vars.css';
import { DUR, LOW_DPR, MORE_CONTRAST, RADIUS, REDUCED_MOTION, SPACE, TOUCH_MIN } from './tokens';
import { NUM, NUMERIC, TEXT } from './typography.css';

const COLUMNS = 'minmax(0, 1fr) 4.25rem minmax(0, 1fr)';

export const page = style({
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100%',
    minWidth: 0,
    background: sj.contentBg,
    color: vars.color.foreground,
});

export const inset = style({ padding: `0 ${SPACE.s4}` });

export const head = style({
    position: 'sticky',
    // 往上疊 1px：高度不是整數像素時，上緣會露出一線後面的列
    top: '-1px',
    zIndex: 1,
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s1,
    padding: `calc(${SPACE.s1} + 1px) ${SPACE.s2} 0`,
    minWidth: 0,
    background: vars.color.panel,
    borderBottom: `0.5px solid ${vars.color.border}`,
    '@media': {
        [LOW_DPR]: { borderBottomWidth: '1px' },
        [MORE_CONTRAST]: { borderBottom: `1px solid ${vars.color.borderBright}` },
    },
});

export const toolbar = style({ display: 'flex', alignItems: 'center', gap: SPACE.s2, minWidth: 0 });

export const picker = style({ flex: '1 1 auto', minWidth: 0 });

export const toAtm = style({
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    gap: SPACE.s1,
    minHeight: TOUCH_MIN,
    padding: `0 ${SPACE.s2}`,
    margin: 0,
    border: 'none',
    borderRadius: RADIUS.md,
    background: 'transparent',
    color: vars.color.accent,
    ...TEXT.callout,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: { '&:focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: '-2px' } },
});

export const toAtmIcon = style({ width: '1rem', height: '1rem', flex: '0 0 auto' });

export const reference = style({ margin: 0, padding: `0 ${SPACE.s1}`, ...TEXT.footnote, ...NUMERIC, color: vars.color.foreground, overflowWrap: 'anywhere' });
export const status = style({ margin: 0, padding: `0 ${SPACE.s1}`, ...TEXT.footnote, color: vars.color.mutedForeground, overflowWrap: 'anywhere' });

export const columns = style({
    display: 'grid',
    gridTemplateColumns: COLUMNS,
    // 和列的左右對齊（head 有左右內距，列沒有）
    margin: `0 -${SPACE.s2}`,
    paddingBottom: SPACE.s1,
    ...TEXT.caption,
    color: vars.color.mutedForeground,
    textAlign: 'center',
});

export const columnSide = style({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', padding: `0 ${SPACE.s1}`, minWidth: 0 });
export const columnTitle = style({ gridColumn: '1 / -1', color: vars.color.foreground });
export const columnStrike = style({ alignSelf: 'end' });

export const row = style({
    display: 'grid',
    gridTemplateColumns: COLUMNS,
    height: 'max(48px, 3rem)',
    boxSizing: 'border-box',
    borderBottom: `0.5px solid ${vars.color.border}`,
    '@media': { [LOW_DPR]: { borderBottomWidth: '1px' } },
});

const cell = style({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    justifyContent: 'center',
    gap: '1px',
    minWidth: 0,
    textAlign: 'center',
});

export const side = style([cell, {
    position: 'relative',
    margin: 0,
    padding: `0 ${SPACE.s1}`,
    border: 'none',
    background: 'transparent',
    color: vars.color.foreground,
    font: 'inherit',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    selectors: {
        '&::before': {
            content: '""',
            position: 'absolute',
            inset: 0,
            background: vars.color.foreground,
            opacity: 0,
            pointerEvents: 'none',
            transition: `opacity ${DUR.fade}ms ease-out`,
        },
        '&:active::before': { opacity: 0.08, transition: `opacity 0s linear ${DUR.press}ms` },
        '&:focus-visible::before': { opacity: 1, background: 'transparent', boxShadow: `inset 0 0 0 2px ${vars.color.accent}` },
    },
    '@media': { [REDUCED_MOTION]: { selectors: { '&::before': { transition: 'none' } } } },
}]);

/** 價內（圖例寫在表格下方，無障礙名稱也會說） */
export const inMoney = style({ background: vars.color.muted });

export const noSide = style([cell, { ...TEXT.footnote, color: vars.color.mutedForeground }]);

export const prices = style({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', minWidth: 0 });

export const live = style({});
export const stale = style({});

export const price = style({
    ...NUM.numMd,
    ...NUMERIC,
    whiteSpace: 'nowrap',
    selectors: {
        [`${live} &`]: { fontWeight: 700, color: vars.color.foreground },
        [`${stale} &`]: { fontWeight: 400, color: vars.color.mutedForeground },
    },
});

export const trade = style({ ...TEXT.footnote, ...NUMERIC, letterSpacing: 0, color: vars.color.mutedForeground, whiteSpace: 'nowrap' });

export const strike = style([cell, { background: sj.islandBg }]);
export const strikeAtm = style([cell, { background: vars.color.accent, color: vars.color.accentForeground }]);

export const strikePrice = style({ ...NUM.numMd, ...NUMERIC });

export const stamp = style({
    ...TEXT.caption,
    ...NUMERIC,
    fontWeight: 500,
    letterSpacing: 0,
    whiteSpace: 'nowrap',
    color: vars.color.mutedForeground,
    selectors: { [`${strikeAtm} &`]: { color: vars.color.accentForeground } },
});

export const legend = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s1, padding: `${SPACE.s3} ${SPACE.s4} ${SPACE.s6}` });
export const legendLine = style({ margin: 0, ...TEXT.footnote, color: vars.color.mutedForeground });
