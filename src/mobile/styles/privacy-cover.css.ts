// src/mobile/styles/privacy-cover.css.ts — 切到其他 App 時的不透明底色（lib/privacy-cover.ts）；無動畫，蓋過通知
import { style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { Z } from './tokens';

export const privacyCover = style({
    position: 'fixed',
    inset: 0,
    zIndex: Z.toast + 1,
    background: vars.color.background,
});
