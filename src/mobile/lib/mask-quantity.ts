// src/mobile/lib/mask-quantity.ts — 遮蔽金額時，已經組好的句子（券商訊息、條件單歷程）裡的數量
//
// 只用在「看」的畫面。確認前的畫面（預覽、滑動確認、改價、減量、刪單、平倉）一律照實顯示：使用者要確認的就是這些數字。

import { maskMoney } from '../../lib/privacy';

const hide = (n: string) => maskMoney(n, true);

/** 「3 張」「500 股」「2 口」的數字換成遮罩；價格（元）不動 */
export function maskQuantitiesIn(text: string, mask: boolean): string {
    return mask ? text.replace(/\d[\d,.]*(?=\s*(?:張|股(?!票)|口))/g, hide) : text;
}

/** 券商訊息：另外遮蔽「N 元」，以及「股數：1000」「餘額 5,000」這種寫在後面的數字 */
export function maskBrokerMessage(text: string, mask: boolean): string {
    if (!mask) return text;
    return maskQuantitiesIn(text, true)
        .replace(/\d[\d,.]*(?=\s*元)/g, hide)
        .replace(/((?:股數|張數|口數|數量|餘股|餘量|餘額|金額)[^\d•]{0,3})\d[\d,.]*/g, (_m, label: string) => label + hide(''));
}
