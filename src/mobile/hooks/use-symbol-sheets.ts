// src/mobile/hooks/use-symbol-sheets.ts — 換商品、離開交易頁時，關掉屬於某一檔商品的面板（掛在殼層）
//
// 下單、委託操作、設條件單、到價提醒的面板掛在殼層（股期・權證的面板掛在交易頁，開關狀態在殼層），第一次開啟要等模組載入，這段時間背景仍可點；用返回鍵也能在面板開著時換頁。
// 不關掉的話，2330 的面板會出現在 2317 的頁面上。這裡只關面板、不送出任何東西：
// - 還沒確認的委託視為按了取消（沒有送出）；持倉多選出清的確認由 lib/batch-exit-auth 處理，不碰。
// - 已經在送出的不會中斷，結果由各面板改用通知告知。

import { useLayoutEffect } from 'react';
import { resolveOrderConfirm } from '../../lib/order-confirm';
import { closeCondWizard } from '../components/cond/cond-link';
import { isBatchExitActive } from '../lib/batch-exit-auth';
import { closeDerivSheet } from '../lib/deriv-link';
import type { MobileRoute } from '../lib/hash-router';
import { closeOrderAction, closeTicket } from '../lib/mobile-store';
import { closePriceAlerts } from '../lib/price-alert-link';

function closeSymbolSheets(): void {
    closeTicket();
    closeOrderAction();
    closeCondWizard();
    closePriceAlerts();
    closeDerivSheet();
    if (!isBatchExitActive()) resolveOrderConfirm(false);
}

/** 進入、換掉、離開交易頁的商品時各關一次（在畫面更新前，不會閃出別檔的面板） */
export function useCloseSheetsOnSymbolChange(route: MobileRoute): void {
    const symbol = route.name === 'trade' ? route.code : null;
    useLayoutEffect(() => {
        if (symbol === null) return undefined;
        closeSymbolSheets();
        return closeSymbolSheets;
    }, [symbol]);
}
