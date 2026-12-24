// src/mobile/styles/index-overview.css.ts — 大盤（市場頁分段與加權、櫃買的交易頁共用）
// - 卡片、左右內縮沿用 GroupedSection；股票列沿用 market-signals.css 的 row（整列按鈕，≥ TOUCH_MIN）。
// - 家數格以 rem 為最小寬度自動換列：360 寬＋字級 1.3 時由 5 欄變 3 欄，不橫向捲動。
// - 漲跌都有文字（標籤、正負號、▲▼），顏色只是輔助。
import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { SPACE } from './tokens';
import { NUM, NUMERIC, TEXT } from './typography.css';

const TONE_COLOR = { up: vars.color.up, down: vars.color.down, flat: vars.color.foreground } as const;

export const stack = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s3,
    minWidth: 0,
});

export const hero = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: SPACE.s3,
    rowGap: SPACE.s1,
    padding: `${SPACE.s3} ${SPACE.s4}`,
    minWidth: 0,
});

export const value = style({
    ...NUM.numHero,
    ...NUMERIC,
    overflowWrap: 'anywhere',
});

const changeBase = style({
    display: 'inline-flex',
    flexWrap: 'wrap',
    columnGap: SPACE.s2,
    ...NUM.numMd,
    ...NUMERIC,
});

export const change = styleVariants(TONE_COLOR, color => [changeBase, { color }]);

export const breadth = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s2,
    padding: `${SPACE.s3} ${SPACE.s4}`,
    minWidth: 0,
});

export const shares = style({
    display: 'flex',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    columnGap: SPACE.s2,
    ...TEXT.footnote,
    ...NUMERIC,
    color: vars.color.mutedForeground,
});

export const counts = style({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(3.25rem, 1fr))',
    gap: SPACE.s2,
    margin: 0,
    minWidth: 0,
});

export const count = style({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: SPACE.s1,
    minWidth: 0,
});

export const countLabel = style({
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

const countBase = style({ margin: 0, ...NUM.numMd, ...NUMERIC, whiteSpace: 'nowrap' });

export const countValue = styleVariants(TONE_COLOR, color => [countBase, { color }]);

const pointsBase = style({ flex: '0 0 auto', ...NUM.numMd, ...NUMERIC, whiteSpace: 'nowrap' });

export const points = styleVariants(TONE_COLOR, color => [pointsBase, { color }]);

export const empty = style({
    margin: 0,
    padding: `${SPACE.s3} ${SPACE.s4}`,
    ...TEXT.subhead,
    color: vars.color.mutedForeground,
});
