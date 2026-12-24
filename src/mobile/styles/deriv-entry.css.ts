// src/mobile/styles/deriv-entry.css.ts — 交易頁標頭資訊列右側的小鍵（股期・權證、標的）
// 外觀是一行小字的膠囊；點擊區只往上擴到 TOUCH_MIN：上方是不能點的統計格，下方是整列可點的當沖資訊列，不可蓋到。
import { style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { sj } from './theme-vars.css';
import { RADIUS, TOUCH_MIN } from './tokens';
import { NUMERIC, TEXT } from './typography.css';

export const pill = style({
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    maxWidth: '100%',
    minWidth: TOUCH_MIN,
    minHeight: '1.625rem',
    margin: '0 0 0 auto',
    padding: '0 0.5rem',
    border: `1px solid ${vars.color.borderBright}`,
    borderRadius: RADIUS.pill,
    background: sj.elevatedBg,
    ...TEXT.footnote,
    ...NUMERIC,
    fontWeight: 600,
    color: vars.color.accent,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&::before': {
            content: '""',
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            height: TOUCH_MIN,
        },
    },
});

export const pillText = style({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
});
