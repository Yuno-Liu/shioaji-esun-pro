// src/mobile/components/update-prompt.tsx — 「有新版本，點此更新」（底部配件槽最上面一列，不擠動內容與買賣鍵）
//
// 只提示，不自行重新整理。重新整理會丟掉填到一半的內容，也會看不到送出中的結果，所以有面板開著、
// 或有委託、改單、刪單、條件單寫入還沒有結果時不顯示；按下當下再檢查一次。

import { useEffect, useSyncExternalStore } from 'react';
import { getPendingOrderConfirm, subscribeOrderConfirm } from '../../lib/order-confirm';
import { getTradingState, subscribeTradingState } from '../../lib/trading-state';
import { startUpdateCheck, useUpdateAvailable } from '../lib/app-update';
import { isBatchExitActive, subscribeBatchExit } from '../lib/batch-exit-auth';
import { getMobileUi } from '../lib/mobile-store';
import { getSheetStackSnapshot, subscribeSheetStack } from '../lib/sheet-stack';
import { orderDispatchInFlight, subscribeTradingActivity, tradeMutationInFlight } from '../lib/trading-activity';
import { anyUnsettled, subscribeUnsettled } from '../lib/unsettled';
import * as controls from '../styles/controls.css';
import * as layout from '../styles/layout.css';
import { getCondWizardRequest, subscribeCondLink } from './cond/cond-link';

export const UPDATE_TEXT = '有新版本，點此更新';

/** 現在不可重新整理：有面板開著，或有還沒確定結果的動作 */
export function updateBlocked(): boolean {
    const ui = getMobileUi();
    return getSheetStackSnapshot().depth > 0
        // 面板還在載入、尚未登記到面板堆疊時
        || ui.ticket !== null || ui.orderAction !== null || getCondWizardRequest() !== null || getPendingOrderConfirm() !== null
        || ui.envSwitch !== null || isBatchExitActive() || orderDispatchInFlight() || tradeMutationInFlight()
        || anyUnsettled() || getTradingState().queries.orders.reasons.includes('mutation-outcome');
}

function subscribe(listener: () => void): () => void {
    const stops = [subscribeSheetStack, subscribeTradingActivity, subscribeUnsettled, subscribeCondLink, subscribeOrderConfirm, subscribeBatchExit, subscribeTradingState].map(s => s(listener));
    return () => { stops.forEach(stop => stop()); };
}

function Prompt() {
    if (useSyncExternalStore(subscribe, updateBlocked, updateBlocked)) return null;
    return (
        <div className={layout.updatePrompt} role='status'>
            <button
                type='button'
                className={controls.button.primary}
                onClick={() => { if (!updateBlocked()) location.reload(); }}
                data-testid='update-prompt'
            >
                {UPDATE_TEXT}
            </button>
        </div>
    );
}

export function UpdatePrompt() {
    useEffect(startUpdateCheck, []);
    return useUpdateAvailable() ? <Prompt /> : null;
}
