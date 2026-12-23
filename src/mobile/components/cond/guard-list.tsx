// src/mobile/components/cond/guard-list.tsx — 實際生效的價格範圍（預覽與詳細共用）；系統自動加上的會標示
import type { GuardRow } from './cond-text';
import * as s from './cond.css';

export function GuardList({ rows }: { rows: readonly GuardRow[] }) {
    const limited = rows.some(r => r.value !== '不限');
    const shown = limited ? rows : [{ key: 'none', label: '價格範圍', value: '不限' }];
    return (
        <div className={s.item}>
            {shown.map(r => (
                <span key={r.key} className={s.itemRow}>
                    <span className={`${s.sub} ${s.noShrink}`}>{r.label}</span>
                    <span className={s.itemValue} data-testid={`cond-guard-${r.key}`}>{r.value}</span>
                </span>
            ))}
            {limited && <span className={s.sub}>觸發時價格超出這個範圍就不會自動送單，會先問你。</span>}
        </div>
    );
}
