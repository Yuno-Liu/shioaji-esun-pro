// src/mobile/components/privacy-eye-button.tsx — 頁首的「遮蔽金額」眼睛鍵（持倉頁、帳戶頁；設計規格 §7.7、§7.8）
//
// 與帳戶頁「顯示」的「遮蔽金額」是同一個設定（lib/privacy.ts），任一處切換，所有畫面立即跟著變。

import { Eye, EyeOff } from 'lucide-react';
import { setPrivacyMoney, usePrivacyMoney } from '../../lib/privacy';
import { IconButton } from '../ui/icon-button';

export function PrivacyEyeButton() {
    const hidden = usePrivacyMoney();
    return <IconButton icon={hidden ? EyeOff : Eye} ariaLabel='遮蔽金額' pressed={hidden} onClick={() => setPrivacyMoney(!hidden)} testId='privacy-eye' />;
}
