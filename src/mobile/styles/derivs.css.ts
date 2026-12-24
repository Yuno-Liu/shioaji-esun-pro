// src/mobile/styles/derivs.css.ts — 「股期・權證」面板（設計規格 §7.3）
// 列沿用 market-signals.css 的 row（整列按鈕，≥ TOUCH_MIN）；360 寬＋字級 1.3 時篩選與列內的小項目換行，不橫向捲動。
import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { sj } from './theme-vars.css';
import { RADIUS, SPACE } from './tokens';
import { NUM, NUMERIC, TEXT } from './typography.css';

export const stack = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s3,
    minWidth: 0,
});

export const head = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s1,
    margin: `${SPACE.s4} 0 ${SPACE.s1_5}`,
    minWidth: 0,
    selectors: { '&:first-child': { marginTop: 0 } },
});
export const headTitle = style({ margin: 0, ...TEXT.headline });

/** 說明、查詢時間 */
export const line = style({
    margin: 0,
    ...TEXT.footnote,
    ...NUMERIC,
    color: vars.color.mutedForeground,
    overflowWrap: 'anywhere',
});

/** 現貨：名稱、價格與漲跌 */
export const spot = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: SPACE.s2,
    rowGap: '0.125rem',
    margin: 0,
    ...TEXT.subhead,
    ...NUMERIC,
});

export const list = style({
    listStyle: 'none',
    margin: 0,
    padding: 0,
    borderRadius: RADIUS.lg,
    background: sj.groupedBg,
    overflow: 'hidden',
    minWidth: 0,
});
globalStyle(`${list} > li + li`, { borderTop: `1px solid ${vars.color.border}` });

/** 沒有價格時的文字：不和數字一樣大 */
export const noPrice = style({
    flex: '0 0 auto',
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

/** 權證的名稱要看得到最後幾個字（同一檔股票只差在那裡）：放不下時換行，不截斷 */
export const title = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: SPACE.s1_5,
    flex: '1 1 auto',
    minWidth: 0,
});
export const name = style({ ...TEXT.headline, minWidth: 0, overflowWrap: 'anywhere' });

export const item = style({ ...NUM.numSm, ...NUMERIC, whiteSpace: 'nowrap' });

export const filters = style({
    display: 'flex',
    flexWrap: 'wrap',
    gap: SPACE.s2,
    minWidth: 0,
});
export const filter = style({ flex: '1 1 auto', maxWidth: '100%' });
export const filterWide = style({ flex: '1 1 100%', maxWidth: '100%' });

/** 符合檔數＋［重新篩選］ */
export const summary = style({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACE.s2,
    minWidth: 0,
});
globalStyle(`${summary} > button`, { flex: '0 0 auto' });
