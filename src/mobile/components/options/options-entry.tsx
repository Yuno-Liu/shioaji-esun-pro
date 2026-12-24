// src/mobile/components/options/options-entry.tsx — 開啟台指選擇權 T 字報價（#/options）的入口，與記住的到期日
//
// 入口放在：加權指數、台指期（TXF／MXF／TMF）、台指選擇權的交易頁，以及市場頁「大盤」的加權。
// 記住的到期日存 sessionStorage（這次開啟 App 期間）：從交易頁返回時回到同一個到期。
// 看到哪裡（chainPlace）只給返回用：從入口進去是重新開啟，價平放中間，所以點入口時清掉。

import { expiryKey, isChainContract } from '../../../lib/option-expiry';
import type { ContractBase, ContractInfo } from '../../../lib/types/contract';
import { navigate } from '../../lib/hash-router';
import * as s from '../../styles/options-entry.css';
import { Chip } from '../../ui/chip';

export const OPTION_EXPIRY_KEY = 'sj-mobile-options-expiry';

let remembered: string | null = null;

/** `${代碼}:${到期日}`（lib/option-expiry expiryKey） */
export function savedOptionExpiry(): string | null {
    if (remembered) return remembered;
    try {
        return sessionStorage.getItem(OPTION_EXPIRY_KEY);
    } catch {
        return null;
    }
}
export function saveOptionExpiry(key: string): void {
    remembered = key;
    try {
        sessionStorage.setItem(OPTION_EXPIRY_KEY, key);
    } catch {
        // 不能寫入時只在記憶體記住
    }
}
export function resetOptionExpiryForTest(): void { remembered = null; }

/** 上次看到哪裡：哪個到期、最上面那一列、那一列捲過多少 */
export interface ChainPlace { key: string; strike: number; offset: number }
let place: ChainPlace | null = null;
export const chainPlace = (): ChainPlace | null => place;
export function saveChainPlace(next: ChainPlace | null): void { place = next; }

/** 這個商品的交易頁要不要有「選擇權」入口 */
export function hasOptionChain(c: ContractBase | undefined): boolean {
    if (!c) return false;
    if (c.security_type === 'IND') return c.code === 'IX0001';
    if (c.security_type === 'FUT') return /^(TXF|MXF|TMF)[A-Z]?\d*$/.test(c.code);
    return c.security_type === 'OPT' && /^TX[0-9A-Z]/.test(c.code);
}

/** contract：選擇權時，打開它的到期日 */
export function OptionsEntry({ contract }: { contract: ContractBase | undefined }) {
    if (!hasOptionChain(contract)) return null;
    return (
        <div className={s.row}>
            <Chip
                label='選擇權'
                ariaLabel='開啟台指選擇權報價'
                testId='options-entry'
                onClick={() => {
                    saveChainPlace(null);
                    if (contract && 'delivery_date' in contract && isChainContract(contract as ContractInfo)) {
                        const { root, delivery_date: date } = contract as ContractInfo;
                        if (root) saveOptionExpiry(expiryKey(root, date!));
                    }
                    navigate({ name: 'options' });
                }}
            />
        </div>
    );
}
