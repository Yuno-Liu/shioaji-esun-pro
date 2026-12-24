// src/mobile/lib/privacy-cover.ts — 切到其他 App 時蓋住畫面（只在「遮蔽金額」開啟時；設計規格 §7.8）
//
// 頁面隱藏（visibilitychange）時同步加上一片不透明底色，回來立刻移除。直接操作 DOM，不經過 React：
// 隱藏後瀏覽器可能不再繪製，等重新渲染就來不及；也不影響已開啟的面板、焦點與恢復閘門（它們各自聽同一個事件）。
// pageshow、focus 與點一下底色是保險：萬一回來時沒有收到 visibilitychange，也不會一直蓋著。

import { getPrivacyMoney } from '../../lib/privacy';
import { privacyCover } from '../styles/privacy-cover.css';

let uninstallCurrent: (() => void) | null = null;

/** 安裝；重複執行（HMR）只會有一組監聽器。回傳解除函式。 */
export function installPrivacyCover(): () => void {
    uninstallCurrent?.();
    let cover: HTMLElement | null = null;
    const remove = () => {
        cover?.remove();
        cover = null;
    };
    const sync = () => {
        if (document.visibilityState !== 'hidden' || !getPrivacyMoney()) return remove();
        if (cover) return;
        cover = document.createElement('div');
        cover.className = privacyCover;
        cover.setAttribute('aria-hidden', 'true');
        cover.dataset.testid = 'privacy-cover';
        cover.addEventListener('pointerdown', remove);
        document.body.appendChild(cover);
    };
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('pageshow', sync);
    window.addEventListener('focus', sync);
    const uninstall = () => {
        remove();
        document.removeEventListener('visibilitychange', sync);
        window.removeEventListener('pageshow', sync);
        window.removeEventListener('focus', sync);
        if (uninstallCurrent === uninstall) uninstallCurrent = null;
    };
    uninstallCurrent = uninstall;
    return uninstall;
}
