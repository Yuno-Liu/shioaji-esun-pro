// src/mobile/styles/options-entry.css.ts — 「選擇權」入口的一列（交易頁、大盤）
// Chip 外觀 36px、點擊區上下擴到 TOUCH_MIN，所以上下留白，不和相鄰的控制重疊。
import { style } from '@vanilla-extract/css';
import { SPACE } from './tokens';

export const row = style({
    display: 'flex',
    padding: `${SPACE.s2} ${SPACE.s4}`,
    minWidth: 0,
});
