// src/mobile/styles/watchlist.css.ts — 自選、排行與搜尋面板（設計規格 §7.2、§4.7、§4.8、§6.12–§6.14）
// - 頁面表面 contentBg（淺色主題含漲跌色文字的清單放白底，§4.8 規則 9）；頁首與分段用 ui/* 共用元件。
// - 自選列 64px（依使用者參考圖改版）：左第一行名稱 headline、第二行代碼＋市場標記＋徽章（試撮、處置）；
//   右第一行成交價（比 numMd 大一級、漲跌色＋PriceFlash 覆蓋層）、第二行「漲跌 漲跌幅」或總量（純文字、漲跌色）；
//   迷你走勢 canvas（可在帳戶頁關閉）；列尾快速下單鍵 IconButton 44（指數、組合商品不顯示）。
// - 排行列與自選列共用 components/quote-row.tsx（同一套兩行列）；名次是名稱前的小字，附加資訊在第二行。
// - 編輯模式：列首移除鍵（rowLeading）、列尾「⋯」＋拖曳握把（grip，touch-action none）；拖曳中的列 rowDragging（transform 由 JS 寫入）。
// - 底部指數列（indexStrip）放在殼層配件槽（bar 材質上：標籤、數值、漲跌幅文字一律 foreground，方向以有色 ▲▼ 圖形表示）；
//   右端收合／展開鍵（indexToggle）。展開面板的樣式在 watch-index-panel.css.ts（隨面板延遲載入）。
// - 髮絲線左內縮 16；捲動容器內的列用 pressableRow（延後 80ms 加深）。
// - 列大小（清單 ul 的 data-density：compact／large）、公司標誌、漲跌停整列填滿的樣式都集中在價格欄樣式之後。
// - 顏色只用 vars／sj；漲跌只用 vars.color.up／down 並附 ▲▼ 或正負號；不用 color-mix()、:has()、linear()；
//   只動畫 opacity（按壓、骨架、跳價閃爍皆由共用元件處理）與拖曳排序的 transform（lib/watch-reorder.ts 寫入）。
import { createVar, globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../../theme.css';
import { inkLayer } from './primitives.css';
import { sj } from './theme-vars.css';
import { ELEVATION, LOW_DPR, MORE_CONTRAST, RADIUS, SAFE_LEFT, SAFE_RIGHT, SIZE, SPACE, TOUCH_MIN } from './tokens';
import { NUM, NUMERIC, TEXT } from './typography.css';

/** 頁面左右邊距（＋安全區；main 已讓出安全區時 env() 在直式為 0） */
const PAD_X = SPACE.s4;
const HAIRLINE = `0.5px solid ${vars.color.border}`;

// ---- 頁面 ----

export const page = style({
    minHeight: '100%',
    paddingBottom: SPACE.s6,
    background: sj.contentBg,
    color: vars.color.foreground,
});

/** 頁首下方的控制區（分段、清單切換、說明）：左右 16 */
export const controls = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s2,
    padding: `${SPACE.s1} calc(${PAD_X} + ${SAFE_RIGHT}) ${SPACE.s2} calc(${PAD_X} + ${SAFE_LEFT})`,
    minWidth: 0,
});

/** 清單列：清單分頁（自己的清單＋固定清單「股期近月」「股期遠月」，一定有分頁）＋最後的「＋」新增清單鍵 */
export const listBar = style({
    display: 'flex',
    alignItems: 'center',
    gap: SPACE.s1,
    minWidth: 0,
});

/** 多個自選清單的分頁（Segmented scroll 變體）：不撐出頁寬，自己橫向捲動 */
export const listTabs = style({
    flex: '1 1 auto',
    minWidth: 0,
});

/** 編輯模式的清單工具（重新命名、刪除清單）：點擊區 TOUCH_MIN */
export const listTools = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: SPACE.s2,
    minWidth: 0,
});

export const listTool = style({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: TOUCH_MIN,
    padding: `0 ${SPACE.s3}`,
    margin: 0,
    borderRadius: RADIUS.md,
    border: `0.5px solid ${vars.color.border}`,
    background: sj.elevatedBg,
    color: vars.color.foreground,
    ...TEXT.callout,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&:disabled': { opacity: 0.45, cursor: 'default' },
    },
    '@media': {
        [MORE_CONTRAST]: { border: `1px solid ${vars.color.borderBright}` },
    },
});

/** 刪除清單：danger 文字（狀態色，不隨漲跌配色翻轉） */
export const listToolDanger = style({
    color: vars.color.danger,
});

/** 清單名稱面板的表單 */
export const listForm = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s3,
    padding: `${SPACE.s1} 0 ${SPACE.s2}`,
});

export const listFormNote = style({
    margin: 0,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

export const listName = style({
    margin: 0,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

/** 狀態與錯誤區（InlineNote 等）：左右 16 */
export const stateBlock = style({
    padding: `${SPACE.s2} calc(${PAD_X} + ${SAFE_RIGHT}) 0 calc(${PAD_X} + ${SAFE_LEFT})`,
});

// ---- 表頭（名稱｜指標切換鍵｜編輯） ----

/**
 * 表頭高 TOUCH_MIN（編輯鍵 44px）；指標切換鍵外觀 28px，擴張點擊區仍落在表頭內。
 * 可換行：股價類排序時「排序依據 HH:MM:SS ⟳」（styles/watch-sort.css.ts basisLine，order 1、佔滿一行）排在第二行。
 */
export const listHeader = style([{
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: SPACE.s3,
    // 換行（排序依據列）時兩行之間不留空
    rowGap: 0,
    minHeight: TOUCH_MIN,
    padding: `0 calc(${SPACE.s1} + ${SAFE_RIGHT}) 0 calc(${PAD_X} + ${SAFE_LEFT})`,
    borderBottom: HAIRLINE,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
    '@media': {
        [LOW_DPR]: { borderBottomWidth: '1px' },
        [MORE_CONTRAST]: { borderBottom: `1px solid ${vars.color.borderBright}` },
    },
}]);

/**
 * 指標切換鍵：外觀 28px 文字鍵，點擊區以 ::before 上下擴到 TOUCH_MIN（左右各擴 8px）。
 * 下方的擴張區會與第一列重疊（字級預設 8px，字級放大時 TOUCH_MIN 隨 rem 變大、可到約 14px）：
 * 列（li.rowItem 與列按鈕）是 position relative、DOM 在後，不設 z-index 時會畫在擴張區之上而搶走點擊，
 * 實際可點高度只剩約 36–43px，點在表頭下緣稍下方會開成第一檔商品的交易頁。
 * 所以切換鍵 zIndex 1，讓擴張區畫在第一列之上；第一列最矮 56px，被蓋掉上緣後仍 ≥ 44px。
 * main 不是疊層脈絡（layout.css.ts 殼層規則），zIndex 1 仍低於上方插槽與底部 chrome（Z.bars 起）。
 * 上方擴張區落在控制區的下內距（SPACE.s2）；字級放大時可能多出數 px，蓋到控制區最後一個元素的下緣（既有行為）。
 */
export const metricToggle = style({
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: SPACE.s1,
    minHeight: '28px',
    margin: 0,
    padding: 0,
    border: 'none',
    background: 'transparent',
    ...TEXT.footnote,
    fontWeight: 600,
    color: vars.color.accent,
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&::before': {
            content: '""',
            position: 'absolute',
            left: '-8px',
            right: '-8px',
            top: `calc((28px - ${TOUCH_MIN}) / 2)`,
            bottom: `calc((28px - ${TOUCH_MIN}) / 2)`,
        },
    },
});

export const headerName = style({
    // 基準 0：表頭可換行時「名稱」先縮，其他鍵不會被擠到第二行
    flex: '1 1 0',
    minWidth: 0,
});

/** 編輯鍵（watch-edit）：鉛筆＋文字，點擊區 TOUCH_MIN；編輯中 aria-pressed 時 accent */
export const editButton = style({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SPACE.s1,
    minHeight: TOUCH_MIN,
    minWidth: TOUCH_MIN,
    margin: 0,
    padding: `0 ${SPACE.s3}`,
    border: 'none',
    borderRadius: RADIUS.md,
    background: 'transparent',
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&[aria-pressed="true"]': { color: vars.color.accent, fontWeight: 600, background: vars.color.accentDim },
    },
});

export const metricIcon = style({
    width: '0.875rem',
    height: '0.875rem',
    flex: '0 0 auto',
});

// ---- 清單與列 ----

export const list = style({
    listStyle: 'none',
    margin: 0,
    padding: 0,
});

/** 列容器：髮絲線畫在列底、從文字起點（左 16）開始；最後一列不畫 */
export const rowItem = style({
    position: 'relative',
    display: 'flex',
    alignItems: 'stretch',
    minWidth: 0,
    selectors: {
        '&:not(:last-child)::after': {
            content: '""',
            position: 'absolute',
            left: `calc(${PAD_X} + ${SAFE_LEFT})`,
            right: 0,
            bottom: 0,
            height: 0,
            borderBottom: HAIRLINE,
            pointerEvents: 'none',
        },
    },
    '@media': {
        [LOW_DPR]: { selectors: { '&:not(:last-child)::after': { borderBottomWidth: '1px' } } },
        [MORE_CONTRAST]: { selectors: { '&:not(:last-child)::after': { borderBottom: `1px solid ${vars.color.borderBright}` } } },
    },
});

/** 整列可點（開交易頁），長按開操作面板；禁止 iOS 長按選字／彈出選單 */
export const row = style({
    flex: '1 1 auto',
    minWidth: 0,
    display: 'grid',
    // 名稱欄最窄＝其 min-content：名稱（rowTitle 不計入）與第二行的代碼＋市場標記（rowMetaKey），代碼不被擠到截斷
    gridTemplateColumns: 'minmax(min-content, 1fr) auto auto',
    alignItems: 'center',
    columnGap: SPACE.s3,
    minHeight: '64px',
    margin: 0,
    padding: `${SPACE.s1_5} calc(${PAD_X} + ${SAFE_RIGHT}) ${SPACE.s1_5} calc(${PAD_X} + ${SAFE_LEFT})`,
    border: 'none',
    background: 'transparent',
    color: vars.color.foreground,
    textAlign: 'left',
    font: 'inherit',
    cursor: 'pointer',
    touchAction: 'pan-y',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    selectors: {
        '&:focus-visible': { boxShadow: `inset 0 0 0 2px ${vars.color.accent}` },
    },
    '@media': {
        [MORE_CONTRAST]: { selectors: { '&:focus-visible': { boxShadow: `inset 0 0 0 3px ${vars.color.accent}` } } },
    },
});

/** 列尾有鍵（快速下單、編輯模式「⋯」，或指數／組合商品的同寬佔位）：右邊距交給列尾鍵；自選列一律套用 */
export const rowHasTrailing = style({
    paddingRight: SPACE.s1,
});

/** 列首有鍵（編輯模式的移除鍵）：左邊距交給列首鍵 */
export const rowHasLeading = style({
    paddingLeft: SPACE.s1,
});

/** 拖曳中的列：蓋在其他列之上（不透明底＋陰影；位移由 transform 跟手指，lib/watch-reorder.ts） */
export const rowDragging = style({
    zIndex: 2,
    background: sj.contentBg,
    boxShadow: ELEVATION.e2,
});

/** 編輯模式列首的移除鍵（IconButton 44）：圖示 danger */
export const rowLeading = style({
    alignSelf: 'center',
    marginLeft: `calc(${SPACE.s1} + ${SAFE_LEFT})`,
});

globalStyle(`${rowLeading} svg`, { color: vars.color.danger });

/** 拖曳握把：點擊區 TOUCH_MIN、高度隨列；touch-action none（只有握把能拖，列的其他區域照常捲動，§8） */
export const grip = style({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: '0 0 auto',
    alignSelf: 'stretch',
    width: TOUCH_MIN,
    minHeight: TOUCH_MIN,
    margin: 0,
    padding: 0,
    border: 'none',
    borderRadius: RADIUS.md,
    background: 'transparent',
    color: vars.color.mutedForeground,
    cursor: 'grab',
    touchAction: 'none',
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&:disabled': { opacity: 0.45, cursor: 'default' },
        '[data-dragging="true"] &': { cursor: 'grabbing', color: vars.color.foreground },
    },
});

/** 列尾兩個鍵（排行：加入自選＋快速下單；自選編輯模式：⋯＋握把） */
export const trailingPair = style({
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'stretch',
});

/** 已在自選的星號：實心 accent，停用時不變淡（狀態，不是不可用） */
export const starOn = style({});

globalStyle(`${starOn} svg`, { color: vars.color.accent, fill: 'currentColor' });
globalStyle(`${starOn}[disabled]:disabled`, { opacity: 1 });

/** 編輯模式清單底部的「加入股票」 */
export const addSymbolRow = style({
    display: 'flex',
    alignItems: 'center',
    gap: SPACE.s2,
    width: '100%',
    minHeight: '56px',
    margin: 0,
    padding: `0 calc(${PAD_X} + ${SAFE_RIGHT}) 0 calc(${PAD_X} + ${SAFE_LEFT})`,
    border: 'none',
    borderTop: HAIRLINE,
    background: 'transparent',
    ...TEXT.headline,
    color: vars.color.accent,
    textAlign: 'left',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    '@media': {
        [LOW_DPR]: { borderTopWidth: '1px' },
        [MORE_CONTRAST]: { borderTop: `1px solid ${vars.color.borderBright}` },
    },
});

/** 開啟迷你走勢：名稱｜數字｜走勢 */
export const rowWithSpark = style({
    gridTemplateColumns: 'minmax(min-content, 1fr) auto auto',
});

/** 不顯示迷你走勢（設定關閉，或窄螢幕＋字級「大」）：名稱｜數字，數字欄靠右延伸 */
export const rowNoSpark = style({
    gridTemplateColumns: 'minmax(min-content, 1fr) auto',
});

export const rowName = style({
    display: 'flex',
    flexDirection: 'column',
    gap: '0.0625rem',
    minWidth: 0,
});

export const rowTitleLine = style({
    display: 'flex',
    alignItems: 'center',
    gap: SPACE.s1_5,
    minWidth: 0,
});

/**
 * 自選列第一行：名稱（headline、單行省略）。空間不足時由這裡省略吸收。
 * width 0＋minWidth 100%：不計入名稱欄的 min-content（長名稱不撐寬欄位），版面上仍佔滿整欄。
 */
export const rowTitle = style({
    ...TEXT.headline,
    fontWeight: 500,
    color: vars.color.foreground,
    width: 0,
    minWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

/** 第一行有前置小字（排行名次）：名次＋名稱，名稱單行省略；同 rowTitle 不計入名稱欄的 min-content */
export const rowTitleLead = style({
    display: 'flex',
    alignItems: 'baseline',
    gap: SPACE.s1_5,
    width: 0,
    minWidth: '100%',
});

export const rowTitleFlex = style({
    ...TEXT.headline,
    fontWeight: 500,
    color: vars.color.foreground,
    flex: '1 1 0',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

/** 自選列第二行：代碼＋市場標記（rowMetaKey）＋徽章；放不下時徽章換到下一行，不裁切 */
export const rowMeta = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: SPACE.s1,
    rowGap: '0.125rem',
    minWidth: 0,
    ...TEXT.subhead,
    color: vars.color.mutedForeground,
    whiteSpace: 'nowrap',
});

/** 代碼＋市場標記：同一組、不縮、不換行、不省略（代碼是關鍵資訊） */
export const rowMetaKey = style({
    display: 'inline-flex',
    alignItems: 'center',
    gap: SPACE.s1,
    flex: '0 0 auto',
    whiteSpace: 'nowrap',
});

export const rowMetaCode = style({
    ...NUMERIC,
    flex: '0 0 auto',
    whiteSpace: 'nowrap',
});

/** 市場標記（市／櫃／興／期／權／指） */
export const marketTag = style({
    flex: '0 0 auto',
});

/** 處置徽章：紅色（danger，狀態色不隨漲跌配色翻轉）外框，小字 foreground（§4.8 規則 4） */
export const punishBadge = style({
    flex: '0 0 auto',
    padding: '0 0.25rem',
    borderRadius: RADIUS.xs,
    border: `1px solid ${vars.color.danger}`,
    ...TEXT.caption,
    color: vars.color.foreground,
});

export const rowCode = style({
    ...TEXT.headline,
    ...NUMERIC,
    color: vars.color.foreground,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

export const rowSub = style({
    ...TEXT.subhead,
    color: vars.color.mutedForeground,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

/** 試撮（simtrade）徽章：揭示價不是成交，文字＋amber 框線（小字一律 foreground，§4.8 規則 4） */
/** 美股延長時段晶片（盤前／盤後／夜盤＋價＋漲跌幅）：小字、等寬數字，顏色跟著延長時段漲跌（tone）；盤後結束轉灰 */
export const usExt = style({
    flex: '0 0 auto',
    ...TEXT.caption,
    ...NUMERIC,
});

export const usExtClosed = style({
    color: vars.color.mutedForeground,
});

export const simBadge = style({
    flex: '0 0 auto',
    padding: '0 0.25rem',
    borderRadius: RADIUS.xs,
    border: `1px solid ${vars.color.warning}`,
    ...TEXT.caption,
    color: vars.color.foreground,
});

/** 價格欄：價格（＋閃爍覆蓋層）與第二行；日內區間小條（dayRange）的定位基準 */
export const priceCell = style({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    gap: '0.0625rem',
    minWidth: 0,
});

/**
 * 日內區間小條（價格欄正下方）：今日最低（左）→ 最高（右）的 2px 細軌，2×6px 標記現價位置（--p，由列以 inline style 給）。
 * 絕對定位在價格欄外緣下方 2–4px（列的上下內距之內）：不改列高、不佔名稱欄寬度、不蓋到文字。
 * 純裝飾（aria-hidden）：位置與高低價寫在列按鈕的無障礙名稱裡。沒有動畫（不需處理減少動態）。
 */
export const dayRange = style({
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: '-4px',
    height: '2px',
    borderRadius: '1px',
    background: vars.color.borderBright,
    pointerEvents: 'none',
    selectors: {
        '&::after': {
            content: '""',
            position: 'absolute',
            top: '-2px',
            left: 'var(--p)',
            width: '2px',
            height: '6px',
            marginLeft: '-1px',
            borderRadius: '1px',
            background: vars.color.foreground,
        },
    },
});

/** 價格：numMd、漲跌色；閃爍覆蓋層的定位基準（ui/price-flash.css 的 host 另行套用） */
export const rowPrice = style({
    padding: '0 0.25rem',
    margin: '0 -0.25rem',
    borderRadius: RADIUS.xs,
    ...NUM.numMd,
    ...NUMERIC,
    textAlign: 'right',
    whiteSpace: 'nowrap',
});

/** 自選列成交價：比 numMd 大一級（1.0625rem）、漲跌色 */
export const rowPriceLarge = style({
    fontSize: '1.0625rem',
    lineHeight: 1.25,
});

/**
 * 漲停／跌停的成交價（報價列、產業成分股列）：實心 up／down 底疊 inkStrong＋白字（§4.8 規則 3，同 primitives fill.*.strong
 * 的底色與疊黑，但不含按壓加深；單一 class，首屏 JS 只多兩個短 class 名稱），≥4.5:1。
 * 價格前以 ::before 放「漲停／跌停」小標（白字 caption）。文字放在 CSS（不佔首屏 JS）；無障礙名稱由列按鈕的 aria-label 提供。
 */
const limitFill = (color: string, text: string) => style({
    backgroundColor: color,
    backgroundImage: inkLayer.strong,
    color: '#ffffff',
    selectors: {
        '&::before': {
            content: `"${text}"`,
            ...TEXT.caption,
            marginRight: '0.1875rem',
        },
    },
});
export const limitPrice = {
    up: limitFill(vars.color.up, '漲停'),
    down: limitFill(vars.color.down, '跌停'),
};

/** 自選列第二行（漲跌 漲跌幅／總量）：純文字 numSm，字距略開 */
export const rowChange = style({
    ...NUM.numSm,
    ...NUMERIC,
    whiteSpace: 'nowrap',
    textAlign: 'right',
    wordSpacing: '0.375rem',
});

// 編輯模式（列首移除鍵或多選勾選圈＋列尾「⋯」＋握把）比一般列少約 44px：窄螢幕＋大字時漲跌與漲跌幅放不下就換成兩行，
// 不讓靠右的數字往左溢出、蓋到代碼（價格欄 minWidth 0）。一般列不變。
globalStyle(`${rowHasLeading} ${rowChange}`, { whiteSpace: 'normal' });

// 窄螢幕（≤400px，同 quote-row NARROW_WATCH_QUERY）＋字級「大」的排行列：列尾多一顆星號，名稱欄只剩代碼列的最小寬度，
// 漲停小標或較長的「漲跌 漲跌幅」會把名稱擠成「台…」。只在這個版面（自選、持倉不受影響）：
// - 隱藏 ::before 小標（保留實心底；列的無障礙名稱仍含「漲停／跌停」）；
// - 名稱欄最小 4.5rem（名次＋約 3 個字），「漲跌 漲跌幅」放不下時換成兩行（同編輯模式列的規則）。
// 以排行列的 data-testid 選取，避免為此在首屏 QuoteRow 多傳 class（純 CSS，首屏 JS 0 bytes）。
const NARROW_RANKING = 'html[data-sj-font-scale="1.3"] [data-testid="ranking-row"]';
const narrowOnly = (rule: Record<string, string>) => ({ '@media': { '(max-width: 400px)': rule } });
for (const c of [limitPrice.up, limitPrice.down]) {
    globalStyle(`${NARROW_RANKING} ${c}::before`, narrowOnly({ display: 'none' }));
}
globalStyle(`${NARROW_RANKING} ${rowName}`, narrowOnly({ minWidth: '4.5rem' }));
globalStyle(`${NARROW_RANKING} ${rowChange}`, narrowOnly({ whiteSpace: 'normal' }));

// ---- 公司標誌（自選列；帳戶頁可關閉） ----

/** 標誌直徑：標準 28px，緊湊、大字在下方改寫（rem，隨字級） */
const logoSize = createVar();

/** 有標誌的列：左內距讓出標誌的寬度（標誌絕對定位，格線欄位不變） */
export const rowHasLogo = style({
    vars: { [logoSize]: '1.75rem' },
    paddingLeft: `calc(${PAD_X} + ${SAFE_LEFT} + ${logoSize} + ${SPACE.s2})`,
});

// 窄螢幕＋大字時「漲跌 漲跌幅」放不下就換成兩行，不擠掉代碼（同編輯模式列）；放得下時不變
globalStyle(`${rowHasLogo} ${rowChange}`, { whiteSpace: 'normal' });

/** 標誌圓：固定尺寸，先顯示名稱第一個字；圖（components/watch-logo.tsx）載入後疊在上面 */
export const logo = style({
    position: 'absolute',
    left: `calc(${PAD_X} + ${SAFE_LEFT})`,
    top: '50%',
    width: logoSize,
    height: logoSize,
    marginTop: `calc(${logoSize} / -2)`,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '50%',
    overflow: 'hidden',
    background: sj.elevatedBg,
    color: vars.color.foreground,
    fontSize: `calc(${logoSize} / 2)`,
    fontWeight: 600,
    lineHeight: 1,
    // 細框：白底標誌在淺色主題、黑底標誌在深色主題也看得出圓的邊
    selectors: {
        '&::after': {
            content: '""',
            position: 'absolute',
            inset: 0,
            borderRadius: 'inherit',
            border: '1px solid currentColor',
            opacity: 0.16,
        },
    },
});
globalStyle(`${logo} > img`, { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', background: sj.elevatedBg, opacity: 0 });
globalStyle(`${logo} > img[data-ready]`, { opacity: 1 });

// ---- 漲停／跌停整列填滿（自選列；帳戶頁可關閉） ----

/**
 * 整列實心 up／down 底疊 inkStrong＋白字（§4.8 規則 3，與 limitPrice 同一個底色，成交價那格看不出邊界），≥4.5:1。
 * 列上的文字、圖示、徽章框線、焦點框一律白色；迷你走勢是漲跌色的線，改放在 contentBg 底上。
 */
const limitRowFill = (color: string) => style({
    backgroundColor: color,
    backgroundImage: inkLayer.strong,
});
export const limitRow = {
    up: limitRowFill(vars.color.up),
    down: limitRowFill(vars.color.down),
};
for (const c of [limitRow.up, limitRow.down]) {
    // 重複 class 提高權重：蓋過列內各元素自己的顏色（漲跌色、次要文字、移除鍵的 danger、勾選圈的 accent）
    globalStyle(`${c}${c}${c} *`, { color: '#ffffff', outlineColor: '#ffffff' });
    globalStyle(`${c}:not(:last-child)::after`, { borderBottomColor: 'rgba(255,255,255,0.4)' });
    globalStyle(`${c} ${row}:focus-visible`, { boxShadow: 'inset 0 0 0 2px #ffffff' });
    // 按壓：疊黑加深（白色疊層會降低白字的對比）
    globalStyle(`${c} ${row}::after`, { background: '#000000' });
    globalStyle(`${c} ${punishBadge}`, { borderColor: '#ffffff' });
    globalStyle(`${c} ${dayRange}`, { background: 'rgba(255,255,255,0.5)' });
    globalStyle(`${c} ${dayRange}::after`, { background: '#ffffff' });
    globalStyle(`${c} ${logo}`, { background: 'rgba(0,0,0,0.25)' });
    globalStyle(`${c} canvas`, { background: sj.contentBg, borderRadius: RADIUS.xs });
}

/** 迷你走勢 canvas（px 固定，不隨字級；字級「大」時縮窄讓出名稱欄） */
export const spark = style({
    display: 'block',
    width: '56px',
    height: '32px',
    selectors: {
        'html[data-sj-font-scale="1.3"] &': { width: '40px' },
    },
});

// ---- 列大小（清單 ul 的 data-density；標準＝上面的樣式） ----

const COMPACT = `${list}[data-density="compact"]`;
const LARGE = `${list}[data-density="large"]`;

/** 緊湊：列 48px（標準 64px），仍 ≥ 44px；日內區間的標記縮短，不超出列 */
globalStyle(`${COMPACT} ${row}`, { minHeight: '48px', paddingTop: '0.1875rem', paddingBottom: '0.1875rem' });
globalStyle(`${COMPACT} ${rowHasLogo}`, { vars: { [logoSize]: '1.5rem' } });
globalStyle(`${COMPACT} ${dayRange}::after`, { top: '-1px', height: '4px' });

/** 大字：名稱、代碼、價格、漲跌各大一到兩級 */
const rowFonts = (scope: string, title: string, meta: string, price: string, change: string) => {
    globalStyle(`${scope} ${rowTitle}`, { fontSize: title });
    globalStyle(`${scope} ${rowMeta}`, { fontSize: meta });
    globalStyle(`${scope} ${rowPriceLarge}`, { fontSize: price });
    globalStyle(`${scope} ${rowChange}`, { fontSize: change, whiteSpace: 'normal' });
};
globalStyle(`${LARGE} ${row}`, { minHeight: '76px' });
globalStyle(`${LARGE} ${rowHasLogo}`, { vars: { [logoSize]: '2.25rem' } });
rowFonts(LARGE, '1.1875rem', '1rem', '1.375rem', '1rem');
// 編輯模式的列少約 130px：不顯示「漲停／跌停」小標（實心底與無障礙名稱保留）；字級「大」時用標準字
const LARGE_EDIT = `${LARGE} ${rowHasLeading}`;
for (const c of [limitPrice.up, limitPrice.down]) globalStyle(`${LARGE_EDIT} ${c}::before`, { display: 'none' });
rowFonts(`html[data-sj-font-scale="1.3"] ${LARGE_EDIT}`, TEXT.headline.fontSize, TEXT.subhead.fontSize, '1.0625rem', NUM.numSm.fontSize);
// 走勢用較窄的一種（同字級「大」），讓出寬度給放大的數字。只在編輯模式切換大小，走勢那時沒有掛載，不會拉伸已畫好的圖
globalStyle(`${LARGE} ${spark}`, { width: '40px' });
// 窄螢幕＋字級「大」：價格與代碼小一級，名稱與價格才放得下
const NARROW_LARGE = `html[data-sj-font-scale="1.3"] ${LARGE}`;
globalStyle(`${NARROW_LARGE} ${rowPriceLarge}`, narrowOnly({ fontSize: '1.25rem' }));
globalStyle(`${NARROW_LARGE} ${rowMeta}`, narrowOnly({ fontSize: '0.875rem' }));

// 窄螢幕有標誌時走勢用較窄的一種，名稱才不會只剩兩三個字
globalStyle(`${rowHasLogo} ${spark}`, narrowOnly({ width: '40px' }));

// 放不下標誌的版面不顯示標誌（同迷你走勢的規則：寬度讓給名稱，列也不因漲跌換行而變高）。
// display none 的延遲載入圖片不會被抓取。
const noLogo = (scope: string, media: string) => {
    globalStyle(`${scope} ${logo}`, { '@media': { [media]: { display: 'none' } } });
    globalStyle(`${scope} ${rowHasLogo}`, { '@media': { [media]: { paddingLeft: `calc(${PAD_X} + ${SAFE_LEFT})` } } });
};
for (const scale of ['1.15', '1.3']) {
    const html = `html[data-sj-font-scale="${scale}"]`;
    noLogo(`${html} ${list}`, '(max-width: 380px)');
    noLogo(`${html} ${LARGE}`, '(max-width: 440px)');
}
noLogo(LARGE, '(max-width: 380px)');

export const tone = styleVariants({
    up: { color: vars.color.up },
    down: { color: vars.color.down },
    flat: { color: vars.color.flat },
});

/** 列尾鍵（快速下單、編輯模式「⋯」＋握把、排行星號＋下單）：IconButton 44×44，靠右對齊頁邊距 */
export const rowTrailing = style({
    alignSelf: 'center',
    marginRight: `calc(${SPACE.s1} + ${SAFE_RIGHT})`,
    color: vars.color.mutedForeground,
});

/** 指數、組合商品沒有快速下單鍵：與 IconButton 同寬（TOUCH_MIN）的空白佔位，讓價格欄、走勢欄與其他列對齊 */
export const ticketSpacer = style({
    display: 'block',
    flex: '0 0 auto',
    width: TOUCH_MIN,
    height: TOUCH_MIN,
});

// ---- 底部指數列（ShellSlot bottom → 配件槽，bar 材質上） ----

/** 指數列外層：左邊是兩格（收合）或展開面板（indexBody），右端是收合／展開鍵（indexToggle） */
export const indexBar = style({
    display: 'flex',
    alignItems: 'flex-start',
    padding: `0 calc(${SPACE.s1} + ${SAFE_RIGHT}) 0 calc(${SPACE.s2} + ${SAFE_LEFT})`,
});

export const indexBody = style({
    flex: '1 1 auto',
    minWidth: 0,
});

export const indexStrip = style({
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
});

/** 收合／展開鍵：點擊區 TOUCH_MIN×TOUCH_MIN、靠上（展開時在面板右上角）；圖示 foreground（bar 材質） */
export const indexToggle = style({
    flex: '0 0 auto',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: TOUCH_MIN,
    height: TOUCH_MIN,
    margin: 0,
    padding: 0,
    border: 'none',
    background: 'transparent',
    color: vars.color.foreground,
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
});

/** 收合時的圖示：ChevronDown 轉 180°（＝向上，表示可往上展開；不另載 ChevronUp） */
export const indexChevronUp = style({ transform: 'rotate(180deg)' });

export const indexCell = style({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACE.s2,
    minWidth: 0,
    minHeight: TOUCH_MIN,
    margin: 0,
    padding: `0 ${SPACE.s2}`,
    border: 'none',
    background: 'transparent',
    color: vars.color.foreground,
    font: 'inherit',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        // 兩格之間一條髮絲線（不用 :has()）
        '& + &': { boxShadow: `inset 0.5px 0 0 ${vars.color.border}` },
        // 字級「大」：右端多了切換鍵，格約 140px（360 寬）。內距與間距縮小；仍放不下時值換到標籤下一行（不溢出）
        'html[data-sj-font-scale="1.3"] &': { flexWrap: 'wrap', columnGap: SPACE.s1, padding: `0 ${SPACE.s1}` },
    },
});

export const indexLabel = style({
    flex: '0 0 auto',
    ...TEXT.subhead,
    fontWeight: 600,
    color: vars.color.foreground,
});

/**
 * 指數值與漲跌幅：bar 材質上的文字一律 foreground（設計規格 §4.6；§4.8 規則 6、8），方向只由有色的 ▲▼ 圖形（indexArrow）表示。
 * 不截斷、不裁切：放得下時一行；放不下時漲跌幅自動換到值的下一行（flex-wrap，靠右）。
 * 字級「大」固定上下排列（360／390 寬時一行放不下：標籤＋值＋漲跌幅約 200px，格內只有約 150px）。
 */
export const indexValue = style({
    flex: '1 1 auto',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    justifyContent: 'flex-end',
    columnGap: SPACE.s1_5,
    rowGap: 0,
    minWidth: 0,
    ...NUM.numSm,
    ...NUMERIC,
    fontWeight: 600,
    color: vars.color.foreground,
    textAlign: 'right',
    selectors: {
        'html[data-sj-font-scale="1.3"] &': { flexDirection: 'column', alignItems: 'flex-end' },
    },
});

/** 指數值：foreground、不換行 */
export const indexNum = style({
    color: vars.color.foreground,
    whiteSpace: 'nowrap',
});

/** 漲跌幅（帶正負號）：foreground、不換行；前面是方向圖形 */
export const indexPct = style({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.1875rem',
    color: vars.color.foreground,
    whiteSpace: 'nowrap',
});

/** 方向圖形（SVG 三角形，aria-hidden）：顏色由 tone.up／down 提供（圖形門檻 3:1，§4.8 規則 8）；尺寸隨字級 */
export const indexArrow = style({
    display: 'block',
    flex: '0 0 auto',
    width: '0.5rem',
    height: '0.5rem',
});

// ---- 長按操作面板 ----

export const actionSheet = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s4,
    paddingTop: SPACE.s1,
});

// GroupedSection 預設左右內縮 16（頁面用）；面板 body 已有內距，這裡歸零（同 order-action.css.ts）
globalStyle(`${actionSheet} section`, { marginLeft: 0, marginRight: 0 });

/** 買／賣方向小膠囊（ListRow leading；文字＋實心 up／down，fill.<tone>.strong 提供底色） */
export const sideBadge = style({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '1.5rem',
    height: '1.5rem',
    borderRadius: RADIUS.sm,
    ...TEXT.caption,
    fontWeight: 700,
});

/** 移除列：與 ListRow 同版面，文字 danger（狀態色，不隨配色翻轉） */
export const dangerRow = style({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    minHeight: TOUCH_MIN,
    margin: 0,
    padding: `0.6875rem ${SPACE.s4}`,
    border: 'none',
    background: 'transparent',
    ...TEXT.headline,
    color: vars.color.danger,
    textAlign: 'left',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&:disabled': { opacity: 0.45, cursor: 'default' },
    },
});

// ---- 排行（ranking-list.tsx） ----

export const rankControls = style({
    display: 'flex',
    flexDirection: 'column',
    gap: SPACE.s2,
    padding: `0 calc(${PAD_X} + ${SAFE_RIGHT}) ${SPACE.s2} calc(${PAD_X} + ${SAFE_LEFT})`,
    minWidth: 0,
});

export const rankMeta = style({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACE.s2,
    minHeight: TOUCH_MIN,
    minWidth: 0,
});

/** 「更新於 hh:mm:ss」：caption 字級改 footnote（mutedForeground 在 contentBg 上） */
export const rankMetaText = style({
    flex: '1 1 auto',
    minWidth: 0,
    ...TEXT.footnote,
    color: vars.color.mutedForeground,
});

/** 更新鍵：compact 外觀（2.25rem）＋點擊區擴到 TOUCH_MIN（ui/chip.css 的 expandHit） */
export const rankRefresh = style({
    flex: '0 0 auto',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: SIZE.controlCompact,
    padding: `0 ${SPACE.s3}`,
    margin: 0,
    borderRadius: RADIUS.md,
    border: `0.5px solid ${vars.color.border}`,
    background: sj.elevatedBg,
    color: vars.color.foreground,
    ...TEXT.callout,
    ...NUMERIC,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    selectors: {
        '&:disabled': { opacity: 0.45, cursor: 'default' },
    },
    '@media': {
        [MORE_CONTRAST]: { border: `1px solid ${vars.color.borderBright}` },
    },
});

/** 排行名次：名稱前的小字（numSm mutedForeground，設計規格 §7.2 列首名次） */
export const rankNo = style({
    flex: '0 0 auto',
    ...NUM.numSm,
    ...NUMERIC,
    color: vars.color.mutedForeground,
});

/** 排行第二行的附加資訊（量／值／價差）：不縮、不換行，放不下時整組換到下一行 */
export const rankExtra = style({
    flex: '0 0 auto',
    ...NUMERIC,
    whiteSpace: 'nowrap',
});

// ---- 搜尋面板（search-sheet.tsx） ----

/** 搜尋欄：面板 body 內 sticky 頂端；不透明（面板底色），不模糊（§4.6：sticky 列不用 backdrop-filter） */
export const searchBar = style({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    margin: `0 calc(-1 * ${vars.space.md})`,
    padding: `${SPACE.s1} ${vars.space.md} ${SPACE.s2}`,
    background: vars.color.panel,
});

export const searchInput = style({
    display: 'block',
    width: '100%',
    minHeight: TOUCH_MIN,
    padding: `0 ${SPACE.s3}`,
    boxSizing: 'border-box',
    borderRadius: RADIUS.md,
    border: `1px solid ${vars.color.border}`,
    background: sj.islandBg,
    color: vars.color.foreground,
    // 輸入字級 ≥16px（避免 iOS 聚焦放大）
    fontSize: 'max(16px, 1rem)',
    WebkitAppearance: 'none',
    appearance: 'none',
    selectors: {
        '&::placeholder': { color: vars.color.mutedForeground },
        '&:focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: '2px' },
    },
    '@media': {
        [MORE_CONTRAST]: { border: `1px solid ${vars.color.borderBright}` },
    },
});

export const searchStatus = style({
    margin: `${SPACE.s2} 0`,
    ...TEXT.subhead,
    color: vars.color.mutedForeground,
});

export const resultList = style({
    listStyle: 'none',
    margin: 0,
    padding: 0,
});

export const resultItem = style({
    position: 'relative',
    minWidth: 0,
    selectors: {
        '&:not(:last-child)': { borderBottom: HAIRLINE },
    },
    '@media': {
        [LOW_DPR]: { selectors: { '&:not(:last-child)': { borderBottomWidth: '1px' } } },
        [MORE_CONTRAST]: { selectors: { '&:not(:last-child)': { borderBottom: `1px solid ${vars.color.borderBright}` } } },
    },
});

/**
 * 搜尋面板 sticky 搜尋欄（searchBar）的高度：上內距＋輸入框（TOUCH_MIN）＋下內距。
 * 結果列的鍵以 scroll-margin-top 讓出這段，scrollIntoView 與焦點移動才不會把列停在搜尋欄底下
 * （遮擋檢查：橫向 844×390 時面板矮，「目前商品」列曾被搜尋欄蓋住）。自選搜尋與切換商品面板共用。
 */
export const SEARCH_BAR_H = `calc(${TOUCH_MIN} + ${SPACE.s1} + ${SPACE.s2})`;

globalStyle(`${resultItem} button`, { scrollMarginTop: SEARCH_BAR_H });

export const resultRow = style({
    display: 'flex',
    alignItems: 'center',
    gap: SPACE.s2,
    minHeight: '56px',
    minWidth: 0,
});

/** 結果主鍵（開交易頁）：與自選列同樣式（代碼 headline＋名稱、第二行種類） */
export const resultMain = style({
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: '0.0625rem',
    alignSelf: 'stretch',
    minHeight: TOUCH_MIN,
    margin: 0,
    padding: `${SPACE.s1_5} 0`,
    border: 'none',
    background: 'transparent',
    color: vars.color.foreground,
    textAlign: 'left',
    font: 'inherit',
    cursor: 'pointer',
    touchAction: 'manipulation',
    WebkitTapHighlightColor: 'transparent',
    outline: 'none',
    selectors: {
        '&:focus-visible': { boxShadow: `inset 0 0 0 2px ${vars.color.accent}`, borderRadius: RADIUS.md },
    },
});

export const resultName = style({
    ...TEXT.headline,
    fontWeight: 400,
    color: vars.color.foreground,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

/** 結果列尾的晶片（加入自選、交易）：沿用 ui/chip.css 的 chip 外觀，再固定不換行 */
export const resultChip = style({
    flex: '0 0 auto',
});

/** 加入失敗訊息：小字一律 foreground，amber 只用於左側條（§4.8 規則 4） */
export const resultMessage = style({
    margin: `0 0 ${SPACE.s2}`,
});
