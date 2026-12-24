// src/mobile/components/cond/wizard-fields.tsx — 建立面板共用的輸入：欄位、條件卡、商品搜尋（延遲載入）

import { useId, useState } from 'react';
import type { ContractInfo } from '../../../lib/types/contract';
import { usePacedQuote, type PacedQuote } from '../../hooks/use-paced-quote';
import { useProductSearch, suggestionSubText } from '../../hooks/use-product-search';
import { fmtInt } from '../../lib/num-format';
import { pressableRow } from '../../styles/primitives.css';
import * as search from '../../styles/watchlist.css';
import { Segmented } from '../../ui/segmented';
import { Stepper } from '../../ui/stepper';
import { depthBook, DepthLadder } from '../depth-ladder';
import { priceText } from './cond-text';
import * as s from './cond.css';
import { productProblem } from './engine-view';
import { LEAF_SPECS, parseNumber, PRICE_MODES, stepPrice, type FieldSpec, type LeafForm, type Problems } from './wizard-model';

/** 標題＋輸入＋問題；問題出現在欄位正下方並由輸入框引用 */
export function Field({ label, problem, hint, children }: { label: string; problem?: string; hint?: string; children: (ids: { describedBy: string | undefined }) => React.ReactNode }) {
    const id = useId();
    return (
        <div className={s.field}>
            <span className={s.label}>{label}</span>
            {children({ describedBy: problem ? id : undefined })}
            {problem
                ? <p className={s.problem} id={id} role='status' data-testid='cond-problem'><span className={s.problemMark} aria-hidden='true'>▲ </span>{problem}</p>
                : hint ? <p className={s.note}>{hint}</p> : null}
        </div>
    );
}

export function PriceField({ label, value, onChange, contract, last, problem, testId, disabled }: {
    label: string; value: string; onChange: (v: string) => void; contract: ContractInfo | undefined; last: number | null; problem?: string; testId: string; disabled?: boolean;
}) {
    return (
        <Field label={label} problem={problem}>
            {() => (
                <Stepper
                    value={value} onChange={onChange} onStep={d => onChange(stepPrice(contract, value, d, last))} inputMode='decimal'
                    ariaLabel={`${label}（元）`} decLabel={`${label}減一檔`} incLabel={`${label}加一檔`} unit='元' invalid={!!problem} testId={testId} disabled={disabled}
                />
            )}
        </Field>
    );
}

export function NumberField({ label, value, onChange, min, max, step, unit, decimals, problem, hint, testId, disabled }: {
    label: string; value: string; onChange: (v: string) => void; min: number; max: number; step: number; unit: string; decimals: number; problem?: string; hint?: string; testId: string; disabled?: boolean;
}) {
    const n = parseNumber(value);
    const go = (d: 1 | -1) => {
        // 對齊到步進的整數倍，1 張按加 10 會變成 10 而不是 11
        const base = n ?? min;
        const next = d > 0 ? (Math.floor(base / step + 1e-9) + 1) * step : (Math.ceil(base / step - 1e-9) - 1) * step;
        onChange(String(Number(Math.min(max, Math.max(min, next)).toFixed(decimals))));
    };
    return (
        <Field label={label} problem={problem} hint={hint}>
            {() => (
                <Stepper
                    value={value} onChange={onChange} onStep={go} inputMode={decimals > 0 ? 'decimal' : 'numeric'}
                    ariaLabel={`${label}（${unit}）`} decLabel={`${label}減少`} incLabel={`${label}增加`} unit={unit} invalid={!!problem} testId={testId}
                    atMin={n !== null && n <= min} atMax={n !== null && n >= max} disabled={disabled}
                />
            )}
        </Field>
    );
}

export function DateTimeField({ type, label, value, onChange, problem, min, max, testId }: { type: 'date' | 'time'; label: string; value: string; onChange: (v: string) => void; problem?: string; min?: string; max?: string; testId: string }) {
    return (
        <Field label={label} problem={problem}>
            {({ describedBy }) => (
                <input
                    type={type} className={s.input} value={value} min={min} max={max} aria-label={label} aria-invalid={problem ? true : undefined}
                    aria-describedby={describedBy} onChange={e => onChange(e.target.value)} data-testid={testId}
                />
            )}
        </Field>
    );
}

// ---- 條件 ----

/** 訂閱中斷過的成交（tradeOld）不算 */
export function lastPriceOf(q: PacedQuote | undefined): number | null {
    if (q?.tradeOld) return null;
    const t = q?.lastTrade ?? (q?.tick && !q.tick.simtrade ? q.tick : undefined);
    const p = Number(t?.close);
    return Number.isFinite(p) && p > 0 ? p : null;
}

/** 目前的數值（只供設定時參考，判斷以伺服器為準） */
export function currentText(l: LeafForm, q: PacedQuote | undefined, contract: ContractInfo | undefined): string | null {
    const last = lastPriceOf(q);
    const tick = q?.tradeOld ? undefined : q?.tick;
    switch (l.kind) {
        case 'price': return last === null ? null : `目前 ${priceText(last)} 元`;
        case 'changePct': {
            if (last === null || !contract || !(contract.reference > 0)) return null;
            const pct = (last / contract.reference - 1) * 100;
            return `目前 ${pct > 0 ? '+' : ''}${pct.toFixed(2)}%（參考價 ${priceText(contract.reference)} 元）`;
        }
        case 'bookLevel':
        case 'bookDrop': {
            const price = parseNumber(l.f.price ?? '');
            const book = depthBook(q?.bidask);
            if (price === null || book.empty) return null;
            const hit = book.rows.map(r => (l.f.book === 'ask' ? r.ask : r.bid)).find(x => x && Math.abs(x.price - price) < 1e-6);
            return hit ? `這個價位目前 ${fmtInt(hit.volume)} 張` : '這個價位目前不在五檔內';
        }
        case 'bookRatio': {
            const book = depthBook(q?.bidask);
            return book.bidTotal > 0 && book.askTotal > 0 ? `目前 ${(book.bidTotal / book.askTotal).toFixed(2)} 倍` : null;
        }
        case 'dayExtreme': {
            const v = Number(l.f.extreme === 'low' ? tick?.low : tick?.high);
            return v > 0 ? `今天${l.f.extreme === 'low' ? '最低' : '最高'} ${priceText(v)} 元` : null;
        }
        case 'dayVolume': return tick ? `目前 ${fmtInt(tick.total_volume)} 張` : null;
        default: return null;
    }
}

const EXIT_MODES = [{ value: 'touchLte', label: '停損（跌到）' }, { value: 'touchGte', label: '停利（漲到）' }] as const;

function LeafField({ spec, leaf, exit, contract, last, problem, onChange, days }: {
    spec: FieldSpec; leaf: LeafForm; exit: boolean; contract: ContractInfo | undefined; last: number | null; problem?: string; onChange: (patch: Record<string, string>) => void; days: { min: string; max: string };
}) {
    const value = leaf.f[spec.key] ?? '';
    const testId = `cond-${leaf.id}-${spec.key}`;
    const set = (v: string) => onChange({ [spec.key]: v });
    switch (spec.type) {
        case 'choice': {
            const options = exit && spec.options === PRICE_MODES ? EXIT_MODES : spec.options;
            return (
                <Field label={spec.label} problem={problem}>
                    {() => <Segmented items={options.map(o => ({ ...o, testId: `${testId}-${o.value}` }))} value={value} onChange={set} semantics='toggle' variant={options.length > 2 ? 'wrap' : 'thumb'} ariaLabel={spec.label} testId={testId} />}
                </Field>
            );
        }
        case 'price': return <PriceField label={spec.label} value={value} onChange={set} contract={contract} last={last} problem={problem} testId={testId} />;
        case 'number': return <NumberField {...spec} value={value} onChange={set} problem={problem} testId={testId} />;
        default: return <DateTimeField type={spec.type} label={spec.label} value={value} onChange={set} problem={problem} testId={testId} {...(spec.type === 'date' ? days : { min: '09:00', max: '13:29' })} />;
    }
}

const NO_TRADES: readonly never[] = [];

export function LeafCard({ leaf, exit, contract, code, problems, days, onChange, onReplace, onRemove }: {
    leaf: LeafForm;
    /** 停損／停利：價格方向用停損、停利的說法 */
    exit: boolean;
    contract: ContractInfo | undefined;
    code: string;
    problems: Problems;
    days: { min: string; max: string };
    onChange: (patch: Record<string, string>) => void;
    onReplace: (() => void) | null;
    onRemove: (() => void) | null;
}) {
    const spec = LEAF_SPECS[leaf.kind];
    const quote = usePacedQuote(code);
    const last = lastPriceOf(quote);
    const current = currentText(leaf, quote, contract);
    const book = leaf.kind === 'bookLevel' || leaf.kind === 'bookDrop';
    return (
        <div className={s.card} role='group' aria-label={spec.title} data-testid={`cond-leaf-${leaf.kind}`}>
            <div className={s.cardHead}>
                <h4 className={s.heading}>{spec.title}</h4>
                <span>
                    {onReplace && <button type='button' className={s.button.text} onClick={onReplace} aria-label={`把「${spec.title}」換成別的條件`} data-testid={`cond-${leaf.id}-replace`}>更換</button>}
                    {onRemove && <button type='button' className={s.button.text} onClick={onRemove} aria-label={`移除條件「${spec.title}」`} data-testid={`cond-${leaf.id}-remove`}>移除</button>}
                </span>
            </div>
            <p className={s.note}>{spec.about}</p>
            {spec.fields.map(f => (
                <LeafField key={f.key} spec={f} leaf={leaf} exit={exit} contract={contract} last={last} problem={problems[`${leaf.id}.${f.key}`]} onChange={onChange} days={days} />
            ))}
            {current && <p className={s.strong} data-testid={`cond-${leaf.id}-current`}>{current}</p>}
            {book && (
                <div className={s.stack}>
                    <p className={s.note}>點一下目前五檔的價位，就會帶入上面：</p>
                    <DepthLadder code={code} contract={contract} trades={NO_TRADES} variant='ticket' onPick={(price, side) => onChange({ price: String(price), book: side })} />
                </div>
            )}
            <p className={s.note}>{spec.example}</p>
        </div>
    );
}

// ---- 商品 ----

export function ProductPicker({ onPick }: { onPick: (code: string) => void }) {
    const [query, setQuery] = useState('');
    const { results, status } = useProductSearch(query, true);
    const list = results.filter(r => r.region !== 'US');
    return (
        <div className={s.stack}>
            <input
                className={s.input} type='search' inputMode='search' enterKeyHint='search' autoComplete='off' autoCorrect='off' autoCapitalize='off' spellCheck={false}
                placeholder='代碼或名稱，例如 2330、台積電' aria-label='搜尋股票' value={query} maxLength={40} onChange={e => setQuery(e.target.value)} data-testid='cond-search'
            />
            {status === 'loading' && <p className={s.note} role='status'>搜尋中…</p>}
            {status === 'error' && <p className={s.note} role='status'>搜尋失敗，請稍後再試。</p>}
            {status === 'done' && list.length === 0 && <p className={s.note} role='status'>找不到符合的股票。</p>}
            {list.length > 0 && (
                <ul className={s.list}>
                    {list.map(r => {
                        const problem = productProblem({ security_type: r.security_type, exchange: r.exchange as ContractInfo['exchange'], region: r.region, combo: r.contract?.combo });
                        return (
                            <li key={`${r.security_type}:${r.exchange}:${r.code}`}>
                                <button type='button' className={`${s.plan} ${pressableRow}`} disabled={problem !== null} onClick={() => onPick(r.code)} data-testid='cond-search-result'>
                                    <span className={search.rowTitleLine}><span className={search.rowCode}>{r.code}</span><span className={search.resultName}>{r.name}</span></span>
                                    <span className={s.sub}>{suggestionSubText(r)}{problem ? '・尚未開放' : ''}</span>
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
