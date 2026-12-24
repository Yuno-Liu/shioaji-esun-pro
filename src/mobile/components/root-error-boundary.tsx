// src/mobile/components/root-error-boundary.tsx — 手機根層錯誤邊界（main.tsx）
//
// 分頁與面板另有自己的邊界（route-error-boundary.tsx）。這裡接住其餘的：狀態列、通知、確認面板、分頁列等共用元件出錯時，
// 沒有它整棵樹會被卸載，只剩 mobile.html 的「沒有成功開啟」。
// 不重用桌面的 AppErrorBoundary：它會帶進版面設定與「重設版面」，手機用不到。
// 只提供重新整理，不嘗試恢復：出錯時可能正在送單，要請使用者先核對委託。

import { Component, type ReactNode } from 'react';
import { errorSummary, recordUiError } from '../lib/error-record';
import * as controls from '../styles/controls.css';
import * as layout from '../styles/layout.css';

export const ROOT_ERROR_TEXT = {
    title: '畫面發生錯誤',
    body: '已經送出的委託不受影響，但這裡看不到結果。重新整理後請先到「委託」頁核對，不要直接重送。',
} as const;

export class RootErrorBoundary extends Component<{ children?: ReactNode }, { detail: string | null }> {
    state: { detail: string | null } = { detail: null };

    static getDerivedStateFromError(error: unknown): { detail: string } {
        return { detail: errorSummary(error) };
    }

    componentDidMount(): void {
        // mobile.html 的載入畫面：React 的畫面（或這裡的錯誤說明）已經在 #root 裡，下一次繪製就會顯示
        if (typeof document !== 'undefined') document.getElementById?.('boot-loading')?.remove();
    }

    componentDidCatch(error: unknown): void {
        recordUiError('root', error);
    }

    render(): ReactNode {
        if (this.state.detail === null) return this.props.children;
        return (
            <main className={layout.rootError} role='alert' data-testid='root-error'>
                <h1 className={layout.pageTitle}>{ROOT_ERROR_TEXT.title}</h1>
                <p className={layout.moduleErrorText}>{ROOT_ERROR_TEXT.body}</p>
                <button type='button' className={controls.button.primary} onClick={() => location.reload()} data-testid='root-error-reload'>重新整理</button>
                <p className={layout.moduleErrorDetail}>錯誤內容：{this.state.detail}</p>
            </main>
        );
    }
}
