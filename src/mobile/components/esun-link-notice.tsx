// src/mobile/components/esun-link-notice.tsx — 玉山連線提醒：狀態列下方的提醒列＋「怎麼恢復」說明面板
//
// 狀態與檢查見 lib/esun-link.ts。提醒列每頁都在，可以收起（同一個問題不再出現；帳戶 › 連線的說明一直都在）。
// 面板只說明、重新檢查與導覽到帳戶頁：不啟動服務、不登入、不切換環境、不含下單入口（S1）。

import { TriangleAlert, X } from 'lucide-react';
import { useEffect } from 'react';
import { ENV_SECTION_ID, ESUN_RECONNECT_SECTION_ID, jumpToAccountSection } from '../lib/account-jump';
import { checkEsunLink, closeEsunLinkHelp, dismissEsunLink, openEsunLinkHelp, startEsunLink, useEsunLink, type EsunLinkState } from '../lib/esun-link';
import { ESUN_LINK_IMPACT, ESUN_LINK_STEPS, ESUN_LINK_TITLE, ESUN_START_COMMAND } from '../lib/esun-link-text';
import { taipeiClock } from '../lib/taipei-clock';
import * as controls from '../styles/controls.css';
import * as styles from '../styles/esun-link.css';
import { SELECTABLE } from '../styles/layout.css';
import { srOnly } from '../styles/primitives.css';
import { BottomSheet } from './bottom-sheet';

function goTo(anchor: string): void {
    closeEsunLinkHelp();
    jumpToAccountSection(anchor);
}

function checkedText({ checking, note, checkedAt }: Pick<EsunLinkState, 'checking' | 'note' | 'checkedAt'>): string {
    if (checking) return '檢查中…';
    if (note === 'no-answer') return '這次沒有檢查成功，請確認手機的網路與電腦的連線後再試。';
    if (note === 'starting') return '玉山連線已經啟動，正在確認登入狀態，請等幾秒。';
    return checkedAt ? `${taipeiClock(checkedAt)} 檢查過，狀況還在。` : '';
}

function HelpSheet() {
    const link = useEsunLink();
    const { issue, detail, helpOpen, checking, manualAt } = link;
    return (
        <BottomSheet open={helpOpen} onClose={closeEsunLinkHelp} title={issue ? ESUN_LINK_TITLE[issue] : '玉山連線'} testId='esun-link-sheet'>
            {issue === null ? (
                <p className={styles.text} role='status' data-testid='esun-link-ok'>玉山連線已恢復，可以照常使用。</p>
            ) : (
                <>
                    <p className={styles.text} data-testid='esun-link-impact'>{ESUN_LINK_IMPACT[issue]}</p>
                    {detail && <p className={styles.muted} data-testid='esun-link-detail'>玉山連線回報：{detail}</p>}
                    <h3 className={styles.heading}>怎麼恢復</h3>
                    <ol className={styles.steps} data-testid='esun-link-steps'>
                        {ESUN_LINK_STEPS[issue].map(step => <li key={step}>{step}</li>)}
                    </ol>
                    {issue === 'stopped' && (
                        <p className={styles.muted}>
                            也可以在電腦的專案資料夾執行：
                            <code className={`${styles.code} ${SELECTABLE}`}>{ESUN_START_COMMAND}</code>
                        </p>
                    )}
                    <p className={styles.muted} data-testid='esun-link-checked'>{checkedText(link)}</p>
                    {/* 背景每 30 秒的檢查不念，只念使用者自己按的那次結果 */}
                    <span className={srOnly} role='status'>{manualAt > 0 && !checking ? checkedText({ ...link, checkedAt: manualAt }) : ''}</span>
                </>
            )}
            <div className={styles.actions}>
                {(issue === 'not-production' || issue === 'simulation') && (
                    <button type='button' className={controls.button.primary} onClick={() => goTo(ENV_SECTION_ID)} data-testid='esun-link-go-env'>前往切換環境</button>
                )}
                {issue === 'relogin' && (
                    <button type='button' className={controls.button.primary} onClick={() => goTo(ESUN_RECONNECT_SECTION_ID)} data-testid='esun-link-go-reconnect'>前往重新連線</button>
                )}
                {issue === 'simulation' && (
                    <button type='button' className={controls.button.neutral} onClick={() => { closeEsunLinkHelp(); dismissEsunLink(); }} data-testid='esun-link-keep-sim'>繼續用模擬環境</button>
                )}
                {issue !== null && issue !== 'simulation' && (
                    <button
                        type='button'
                        className={issue === 'stopped' ? controls.button.primary : controls.button.neutral}
                        disabled={checking}
                        onClick={() => { void checkEsunLink(true); }}
                        data-testid='esun-link-recheck'
                    >
                        {checking ? '檢查中…' : '重新檢查'}
                    </button>
                )}
                {issue === null && <button type='button' className={controls.button.primary} onClick={closeEsunLinkHelp} data-testid='esun-link-done'>關閉</button>}
            </div>
        </BottomSheet>
    );
}

export function EsunLinkNotice() {
    useEffect(startEsunLink, []);
    const { issue, dismissed } = useEsunLink();
    return (
        <>
            {/* live region 一直掛著（提醒出現時螢幕報讀才念得到），只念標題、不含按鈕 */}
            <span className={srOnly} role='status' data-testid='esun-link-live'>{issue !== null && !dismissed ? ESUN_LINK_TITLE[issue] : ''}</span>
            {issue !== null && !dismissed && (
                <div className={styles.strip} data-testid='esun-link-strip' data-issue={issue}>
                    <button type='button' className={styles.main} onClick={openEsunLinkHelp} data-testid='esun-link-open'>
                        <TriangleAlert className={styles.icon} size={16} aria-hidden='true' focusable='false' />
                        <span className={styles.title}>{ESUN_LINK_TITLE[issue]}</span>
                        <span className={styles.more}>怎麼恢復</span>
                    </button>
                    <button
                        type='button'
                        className={styles.close}
                        aria-label={issue === 'simulation' ? '繼續用模擬環境，不再提醒' : '收起玉山連線提醒'}
                        onClick={dismissEsunLink}
                        data-testid='esun-link-dismiss'
                    >
                        <X size={18} aria-hidden='true' focusable='false' />
                    </button>
                </div>
            )}
            <HelpSheet />
        </>
    );
}
