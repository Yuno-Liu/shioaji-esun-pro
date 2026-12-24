// src/mobile/components/chart-older-status.tsx — 日 K 較早資料的狀態（圖表下方左側，不蓋住價格；設計規格 §7.3）
//
// 自己訂閱小 store，載入狀態改變只重繪這一列。停下來時整列是按鈕：點一下重試（流量用完、剩不多時會先再查一次流量）。

import { useSyncExternalStore } from 'react';
import type { OlderStop, OlderStore } from '../lib/chart-daily-older';
import * as cs from '../styles/chart.css';

const STOP_TEXT: Record<OlderStop, string> = {
    failed: '載入失敗，點此重試',
    'quota-used': '今日查詢流量已用完，先不載入更早的資料（點此再試）',
    'quota-low': '今日查詢流量剩不多，先不載入更早的資料（點此再試）',
    'quota-unknown': '查不到流量狀態，先不載入更早的資料（點此再試）',
};

function dateText(time: number): string {
    return new Date(time * 1000).toISOString().slice(0, 10).replaceAll('-', '/');
}

export function ChartOlderStatus({ store, onRetry }: { store: OlderStore; onRetry: () => void }) {
    const view = useSyncExternalStore(store.subscribe, store.get, store.get);
    if (!view) return null;
    return (
        <div className={cs.olderRow} role='status' data-testid='chart-older'>
            {view.kind === 'stopped'
                ? <button type='button' className={cs.olderRetry} onClick={onRetry} data-testid='chart-older-retry'>{STOP_TEXT[view.stop]}</button>
                : view.kind === 'loading'
                    ? '載入更早的資料…'
                    : `已載入到 ${dateText(view.time)}${view.end === 'earliest' ? '，已經是最早的資料' : view.end === 'limit' ? '，已到可載入的上限' : ''}`}
        </div>
    );
}
