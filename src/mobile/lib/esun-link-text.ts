// src/mobile/lib/esun-link-text.ts — 玉山連線提醒的文字（提醒列、說明面板、帳戶 › 連線共用）
import type { EsunLinkIssue } from './esun-link';

export const ESUN_LINK_TITLE: Record<EsunLinkIssue, string> = {
    stopped: '玉山連線已停止',
    locked: '玉山登入已鎖定',
    relogin: '玉山尚未登入正式環境',
    'not-production': '玉山尚未登入正式環境',
    simulation: '玉山目前是模擬環境',
};

export const ESUN_LINK_IMPACT: Record<EsunLinkIssue, string> = {
    stopped: '現在看不到玉山最新的持倉與委託，也不能用玉山下單。永豐不受影響；已送到玉山的委託不會因此取消，請用玉山的 App 查看。',
    locked: '登入失敗後已暫停再登入，避免帳號被玉山鎖住。現在看不到玉山的正式帳戶，也不能用它下單。永豐不受影響。',
    relogin: '目前是正式環境，但登入已失效或沒有成功，玉山委託不會送出。永豐不受影響。',
    'not-production': '玉山連線已啟動，但目前停在模擬環境而且沒有登入，看不到正式帳戶，也不能用玉山下單。永豐不受影響。',
    simulation: '玉山登入的是模擬環境，看到的持倉與委託不是正式帳戶，用玉山下單也不會真的成交。',
};

/** 啟動指令（docker-compose.yml 的服務名稱）；只啟動玉山連線，不影響其他服務 */
export const ESUN_START_COMMAND = 'docker compose start esun-bridge';
export const ESUN_CONTAINER = 'shioaji-pro-esun-bridge';

const SWITCH_STEP = '選「玉山 正式環境」，滑動確認後就會登入。';

export const ESUN_LINK_STEPS: Record<EsunLinkIssue, readonly string[]> = {
    stopped: [
        `在電腦打開 Docker Desktop，在 Containers 找到 ${ESUN_CONTAINER}，按啟動（▶）。`,
        '等大約半分鐘，回到這裡按「重新檢查」。',
        '啟動後通常不會自動登入正式環境：如果沒有登入，這裡會接著說明怎麼切換。',
    ],
    locked: ['在電腦確認玉山設定檔的帳號、密碼與憑證都正確。', '用桌面版的玉山選單重新連線（手機不提供強制重試）。'],
    relogin: ['按下方「前往重新連線」，在「玉山重新連線」按「重新連線玉山」。', '確認後等幾秒，這個提醒會自動消失。'],
    'not-production': ['按下方「前往切換環境」。', SWITCH_STEP],
    simulation: ['要用正式帳戶：按下方「前往切換環境」。', SWITCH_STEP, '要繼續用模擬環境：按「繼續用模擬環境」，之後不再提醒。'],
};
