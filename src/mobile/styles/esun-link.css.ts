// src/mobile/styles/esun-link.css.ts — 玉山連線提醒列與說明面板（設計規格 §7.8）
// 提醒列在狀態列下方、捲動容器之外，不透明 panel＋14% amber 淡染；文字 foreground（amber 只用於圖示）。
import { style } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { focusRing, hairlineBottom, pressableRow } from './primitives.css';
import { sj } from './theme-vars.css';
import { RADIUS, SAFE_LEFT, SAFE_RIGHT, SPACE, TOUCH_MIN } from './tokens';
import { TEXT } from './typography.css';

export const strip = style([hairlineBottom, {
    position: 'relative',
    isolation: 'isolate',
    display: 'flex',
    alignItems: 'stretch',
    minHeight: TOUCH_MIN,
    paddingLeft: SAFE_LEFT,
    paddingRight: SAFE_RIGHT,
    background: vars.color.panel,
    color: vars.color.foreground,
    selectors: {
        '&::before': { content: '""', position: 'absolute', inset: 0, zIndex: -1, pointerEvents: 'none', background: vars.color.warning, opacity: 0.14 },
    },
}]);

const button = style([focusRing, pressableRow, {
    border: 'none',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    touchAction: 'manipulation',
}]);

export const main = style([button, {
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    gap: SPACE.s2,
    padding: `${SPACE.s1} 0 ${SPACE.s1} ${SPACE.s3}`,
    textAlign: 'left',
    ...TEXT.subhead,
}]);

export const icon = style({ flex: '0 0 auto', color: vars.color.warning });
export const title = style({ flex: '1 1 auto', minWidth: 0, fontWeight: 600, overflowWrap: 'anywhere' });
export const more = style({ flex: '0 0 auto', color: vars.color.accent, fontWeight: 600 });
export const close = style([button, {
    flex: '0 0 auto',
    width: TOUCH_MIN,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
}]);

export const text = style({ margin: 0, color: vars.color.foreground, ...TEXT.body });
export const muted = style({ margin: `${SPACE.s2} 0 0`, color: vars.color.mutedForeground, overflowWrap: 'anywhere', ...TEXT.subhead });
export const heading = style({ margin: `${SPACE.s4} 0 ${SPACE.s1}`, ...TEXT.headline });
export const steps = style({
    margin: 0,
    paddingLeft: '1.5em',
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s2,
    overflowWrap: 'anywhere',
    ...TEXT.body,
});
export const code = style({
    display: 'block',
    marginTop: SPACE.s1,
    padding: `${SPACE.s2} ${SPACE.s3}`,
    borderRadius: RADIUS.md,
    background: sj.islandBg,
    color: vars.color.foreground,
    fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
    overflowWrap: 'anywhere',
});
export const actions = style({ display: 'flex', flexDirection: 'column', gap: SPACE.s2, marginTop: SPACE.s4 });
