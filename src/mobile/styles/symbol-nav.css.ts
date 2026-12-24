// src/mobile/styles/symbol-nav.css.ts — 交易頁［上一檔］［下一檔］（設計規格 §7.3「上一檔／下一檔」）
//
// 兩顆鍵固定在底部列最左邊（全螢幕圖表的下方列相同），換到指數或美股時位置也不變，拇指可以連按。
// 寬 44px 不隨字級放大：360px 寬、字級 1.3 時買賣鍵才放得下；高度與買賣鍵相同（至少 56px）。
import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { hairlineTop } from './primitives.css';
import { sj } from './theme-vars.css';
import { RADIUS, SIZE, SPACE, TRADE_BUTTON_GAP } from './tokens';
import { NUMERIC, TEXT } from './typography.css';

const row = {
    display: 'flex',
    alignItems: 'center',
    gap: TRADE_BUTTON_GAP,
} as const;

/** 交易頁底部列：［上一檔］［下一檔］＋買賣鍵 */
export const tradeRow = style(row);

export const fullscreenRow = style([hairlineTop, {
    ...row,
    flex: '0 0 auto',
    padding: `8px ${SPACE.s4}`,
    background: vars.color.panel,
}]);

export const group = style({
    flex: '0 0 auto',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
});

export const button = style({
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '44px',
    minHeight: SIZE.controlLarge,
    margin: 0,
    padding: 0,
    border: `0.5px solid ${vars.color.borderBright}`,
    borderRadius: RADIUS.lg,
    background: sj.elevatedBg,
    color: vars.color.foreground,
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&[aria-disabled="true"]': { opacity: 0.45, cursor: 'default' },
    },
});

export const iconPrev = style({ transform: 'rotate(90deg)' });
export const iconNext = style({ transform: 'rotate(-90deg)' });

/** 「3/12」：寬度夠（390px 以上、字級不是「大」）才顯示 */
export const position = style({
    display: 'none',
    textAlign: 'center',
    whiteSpace: 'nowrap',
    ...TEXT.footnote,
    ...NUMERIC,
    color: vars.color.mutedForeground,
    '@media': {
        '(min-width: 390px)': {
            display: 'inline-block',
            selectors: { 'html[data-sj-font-scale="1.3"] &': { display: 'none' } },
        },
    },
});

export const caption = style({
    flex: '1 1 0',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

/** 清單名稱後面的位置：只在兩鍵之間的 position 不顯示時出現（條件相反，同一個畫面只寫一次） */
export const captionPosition = style({
    ...NUMERIC,
    '@media': {
        '(min-width: 390px)': {
            display: 'none',
            selectors: { 'html[data-sj-font-scale="1.3"] &': { display: 'inline' } },
        },
    },
});

/** 買賣兩鍵各半 */
export const tradeButtons = style({
    flex: '1 1 0',
    minWidth: 0,
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
    gap: TRADE_BUTTON_GAP,
});
// 字級 1.3、360px 寬時每顆約 99px：收窄左右內距，「買 進」維持一行
globalStyle(`${tradeButtons} > button`, { padding: '0 4px', whiteSpace: 'nowrap' });

export const grow = style({ flex: '1 1 auto' });
