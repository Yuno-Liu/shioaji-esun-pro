// src/mobile/components/us/us-panel.css.ts — 美股交易頁面板（最佳一檔、明細的日期列；延遲載入）
//
// 明細列沿用 trade.css 的 tickList／tickRow；這裡只有美股多出來的部分。
// 一檔格是不可點的 div（唯讀，手機規格 S1）：不用 pressable／focusRing。
import { style } from '@vanilla-extract/css';
import { vars } from '../../../theme.css';
import { hairlineBottom } from '../../styles/primitives.css';
import { SPACE, TOUCH_MIN } from '../../styles/tokens';
import { NUM, NUMERIC, TEXT } from '../../styles/typography.css';

const ellipsis = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

/** 買量｜買價｜賣價｜賣量：兩價在中間相鄰 */
const bookGrid = {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)',
    columnGap: SPACE.s2,
    alignItems: 'center',
    padding: `0 ${SPACE.s4}`,
} as const;

export const book = style({ display: 'flex', flexDirection: 'column' });

export const bookHead = style([hairlineBottom, {
    ...bookGrid,
    paddingTop: SPACE.s1,
    paddingBottom: SPACE.s1,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
}]);

export const bookRow = style([hairlineBottom, {
    ...bookGrid,
    minHeight: TOUCH_MIN,
    ...NUM.numMd,
    ...NUMERIC,
}]);

export const bookLeft = style({ ...ellipsis, textAlign: 'left' });
export const bookRight = style({ ...ellipsis, textAlign: 'right' });
export const bookPrice = style({ fontWeight: 600 });

export const bookMeta = style({
    display: 'flex',
    justifyContent: 'space-between',
    gap: SPACE.s2,
    padding: `${SPACE.s1} ${SPACE.s4}`,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

/** 明細跨日的日期列 */
export const dayRow = style([hairlineBottom, {
    padding: `${SPACE.s1} 0`,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
    textAlign: 'center',
}]);

export const notes = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s2, padding: `0 ${SPACE.s4}` });
