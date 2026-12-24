// src/mobile/styles/volume-profile.css.ts — 交易頁「分價」（components/volume-profile.tsx；設計規格 §7.3）
//
// - 每列兩行：價格｜量條｜張數｜占比，第二行是外盤、內盤張數與標示。欄寬以 rem 計，360 寬、字級 1.3 時量條仍有約 78px。
// - 外盤漲色、內盤跌色（跟著漲跌配色設定），不分內外的部分灰色；張數都有文字，不只靠顏色。列不能點。
import { style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { hairlineBottom } from './primitives.css';
import { RADIUS, SPACE } from './tokens';
import { NUM, NUMERIC, TEXT } from './typography.css';

export const root = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s1,
    minWidth: 0,
    padding: `${SPACE.s2} ${SPACE.s4}`,
});

export const line = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: SPACE.s3,
    rowGap: '2px',
    margin: 0,
    minWidth: 0,
    ...TEXT.subhead,
    ...NUMERIC,
    color: vars.color.mutedForeground,
});

export const strong = style({ color: vars.color.foreground, fontWeight: 600 });

const grid = {
    display: 'grid',
    gridTemplateColumns: '3.5rem minmax(0, 1fr) 4rem 3rem',
    columnGap: SPACE.s2,
    alignItems: 'center',
} as const;

export const head = style([hairlineBottom, {
    ...grid,
    padding: `${SPACE.s1} 0`,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
}]);

export const list = style({
    listStyle: 'none',
    margin: 0,
    padding: 0,
    ...NUM.numSm,
    ...NUMERIC,
});

export const row = style([hairlineBottom, {
    ...grid,
    rowGap: '2px',
    padding: `${SPACE.s1_5} 0`,
}]);

/** 合併多檔時「低–高」在連接號後換行 */
export const price = style({ gridRow: '1 / span 2', fontWeight: 600 });
export const num = style({ textAlign: 'right', whiteSpace: 'nowrap' });

export const bar = style({ display: 'block', minWidth: 0 });

/** 長度＝這一列的量÷最長那一列；底色是不分內外的部分 */
export const barTotal = style({
    display: 'flex',
    minWidth: '2px',
    height: '0.625rem',
    borderRadius: RADIUS.xs,
    overflow: 'hidden',
    background: vars.color.mutedForeground,
});

export const barOuter = style({ flex: '0 0 auto', background: vars.color.up });
export const barInner = style({ flex: '0 0 auto', background: vars.color.down });

export const detail = style({
    gridColumn: '2 / -1',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: SPACE.s2,
    rowGap: '2px',
    minWidth: 0,
    ...TEXT.footnote,
    ...NUMERIC,
});

export const mark = style({
    padding: '0 4px',
    borderRadius: RADIUS.xs,
    border: `1px solid ${vars.color.accent}`,
    color: vars.color.foreground,
    fontWeight: 600,
    whiteSpace: 'nowrap',
});
