// src/mobile/components/watch-logo.tsx — 自選列的公司標誌圖（延遲載入；設計規格 §7.2）
//
// - 只由 components/quote-row.tsx 在「設定開啟、列可見、商品有標誌索引（個股、指數、期權）」時掛載；上游 lib/symbol-logos 與 company-data 讀取器都在這個
//   chunk 的相依裡，不進首屏。設定關閉時不掛載，也就不讀索引、不抓圖。
// - 圖疊在列上的第一個字之上（styles.logo 固定尺寸，img 絕對定位），載入完成才顯示，所以沒有版面位移；沒有標誌或圖載不到時就是那個字。
// - 圖片來自外部公開網站：referrerPolicy no-referrer，不帶本站網址。

import { useState } from 'react';
import { useSymbolLogo } from '../../lib/symbol-logos';
import type { LogoContract } from './quote-row';

/** 圖片的固有尺寸（實際大小由 styles.logo 決定） */
const LOGO_PX = 28;
// 載過的圖記著：捲動回來重新掛載時不會先閃一下文字
const loaded = new Set<string>();

export function WatchLogoImage({ contract }: { contract: LogoContract }) {
    const src = useSymbolLogo(contract);
    const [, repaint] = useState(0);
    const [failed, setFailed] = useState<string | null>(null);
    if (!src || src === failed) return null;
    return (
        <img
            key={src}
            src={src}
            alt=''
            width={LOGO_PX}
            height={LOGO_PX}
            loading='lazy'
            decoding='async'
            referrerPolicy='no-referrer'
            draggable={false}
            data-ready={loaded.has(src) || undefined}
            data-testid='watch-logo-image'
            onLoad={() => {
                loaded.add(src);
                repaint(n => n + 1);
            }}
            onError={() => {
                loaded.delete(src);
                setFailed(src);
            }}
        />
    );
}
