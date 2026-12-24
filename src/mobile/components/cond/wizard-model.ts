// src/mobile/components/cond/wizard-model.ts — 建立條件單的表單內容、檢查與送出格式（純函式，不發請求）
//
// - 欄位一律存字串；toPlanInput() 只在 firstBadStep() 沒有任何問題時呼叫。
// - 這裡的檢查是為了即時提示，伺服器建立草稿時會再完整檢查一次，以伺服器為準。
// - 停損一律用「到價」（touchLte），不用「跌破」：跌破要先看過另一側，設定時已經低於停損價就不會觸發（設計 §5）。
// - 只開放第一批（FIRST_BATCH_FEATURES）而且伺服器也開放的條件。

import {
    EVENT_LEAVES, FEATURES, FEATURE_LABEL, FIRST_BATCH_FEATURES, FIRST_BATCH_SCOPE, LATCH_DEFAULT_SEC, MAX_LEAVES,
    type ContractRef, type FeatureId, type Leaf, type LeafParams, type Limits, type Plan, type PlanInput, type PriceSpec, type Side,
} from '../../../cond/core/model';
import { hasPriceLimits } from '../../../lib/limit-state';
import { tickSizeFor } from '../../../lib/utils/ticksize';
import type { ContractInfo } from '../../../lib/types/contract';
import { fmtInt } from '../../lib/num-format';
import { addDays, FLATTEN_ONCE_TEXT, isWeekend, priceText, taipeiDate, taipeiEpoch, taipeiTime } from './cond-text';

export type Purpose = 'entry' | 'exit' | 'flatten' | 'custom';
export type BatchKind = 'price' | 'changePct' | 'bookLevel' | 'bookDrop' | 'bookRatio' | 'dayExtreme' | 'dayVolume' | 'atTime' | 'flatten';

export interface LeafForm {
    id: string;
    kind: BatchKind;
    f: Record<string, string>;
    latchSec?: number;
    /** 價格已經自動帶入過或使用者改過：之後不再自動帶入（清空的也不補） */
    priced?: true;
}
export type PriceMode = 'market' | 'offset' | 'fixed' | 'limit';
type OffsetBase = Extract<PriceSpec, { kind: 'limitOffset' }>['base'];

export interface WizardForm {
    purpose: Purpose;
    contract: ContractRef | null;
    accountKey: string | null;
    leaves: LeafForm[];
    /** 只有自訂可以改；其他目的固定 */
    side: Side;
    all: boolean;
    lots: string;
    priceMode: PriceMode;
    /** 讓幾檔（0 以上）：買進往上加、賣出往下減 */
    ticks: string;
    base: OffsetBase;
    fixed: string;
    min: string;
    max: string;
    onFire: 'send' | 'ask';
    validity: 'today' | 'date';
    date: string;
    note: string;
}

// ---- 條件的說明與欄位 ----

export type FieldSpec =
    | { key: string; type: 'choice'; label: string; options: readonly { value: string; label: string }[] }
    | { key: string; type: 'price'; label: string }
    | { key: string; type: 'number'; label: string; unit: string; min: number; max: number; step: number; decimals: number; hint?: string }
    | { key: string; type: 'time'; label: string }
    | { key: string; type: 'date'; label: string };

export interface LeafSpec {
    title: string;
    /** 一句話說明 */
    about: string;
    example: string;
    fields: readonly FieldSpec[];
    defaults: Record<string, string>;
}

const BOOK: FieldSpec = { key: 'book', type: 'choice', label: '看哪一邊', options: [{ value: 'bid', label: '委買（排隊買）' }, { value: 'ask', label: '委賣（排隊賣）' }] };
const CMP: FieldSpec = { key: 'cmp', type: 'choice', label: '比較方式', options: [{ value: 'lte', label: '以下' }, { value: 'gte', label: '以上' }] };
const HOLD: FieldSpec = { key: 'holdSec', type: 'number', label: '要持續多久', unit: '秒', min: 0, max: 300, step: 1, decimals: 0, hint: '避免一閃而過的掛單。0 表示一符合就算。' };

export const PRICE_MODES = [
    { value: 'touchLte', label: '跌到' },
    { value: 'touchGte', label: '漲到' },
    { value: 'crossUp', label: '向上突破' },
    { value: 'crossDown', label: '向下跌破' },
] as const;

export const LEAF_SPECS: Readonly<Record<BatchKind, LeafSpec>> = {
    price: {
        title: '價格到了',
        about: '最新成交價到了你設的價格就成立。',
        example: '例：設「跌到 560 元」，成交價 560 或更低就成立。「突破、跌破」要先看過價格在另一邊，之後越過才算。',
        fields: [{ key: 'mode', type: 'choice', label: '方向', options: PRICE_MODES }, { key: 'price', type: 'price', label: '價格' }],
        defaults: { mode: 'touchLte', price: '' },
    },
    changePct: {
        title: '今天漲跌幾 %',
        about: '和昨天收盤的參考價相比，漲或跌到你設的幅度就成立。',
        example: '例：設「跌 3%」，參考價 100 元的股票成交在 97 元以下就成立。',
        fields: [
            { key: 'dir', type: 'choice', label: '方向', options: [{ value: 'down', label: '下跌' }, { value: 'up', label: '上漲' }] },
            { key: 'pct', type: 'number', label: '幅度', unit: '%', min: 0.01, max: 10, step: 0.5, decimals: 2 },
        ],
        defaults: { dir: 'down', pct: '3' },
    },
    bookLevel: {
        title: '某個價位的掛單量',
        about: '看五檔裡某個價位有多少張在排隊。',
        example: '例：設「580 元的委買剩 100 張以下，持續 3 秒」，代表撐在 580 的買單快沒了。價位不在五檔內時不會送單。',
        fields: [BOOK, { key: 'price', type: 'price', label: '價位' }, CMP,
            { key: 'volume', type: 'number', label: '掛單量', unit: '張', min: 1, max: 999_999, step: 10, decimals: 0 }, HOLD],
        defaults: { book: 'bid', price: '', cmp: 'lte', volume: '100', holdSec: '3' },
    },
    bookDrop: {
        title: '掛單突然變少',
        about: '某個價位的掛單在短時間內少掉一大半就成立。',
        example: '例：設「580 元的委買 10 秒內少 50%」，原本 200 張、10 秒內剩 100 張就成立。',
        fields: [BOOK, { key: 'price', type: 'price', label: '價位' },
            { key: 'dropPct', type: 'number', label: '減少多少', unit: '%', min: 1, max: 100, step: 5, decimals: 0 },
            { key: 'windowSec', type: 'number', label: '多久之內', unit: '秒', min: 1, max: 300, step: 1, decimals: 0 },
            { key: 'minBase', type: 'number', label: '原本至少要有', unit: '張', min: 1, max: 999_999, step: 10, decimals: 0, hint: '掛單本來就很少時，少一點點也會變成很大的比例，所以要設一個起碼的量。' }],
        defaults: { book: 'bid', price: '', dropPct: '50', windowSec: '10', minBase: '50' },
    },
    bookRatio: {
        title: '買賣掛單的比例',
        about: '五檔全部委買張數除以全部委賣張數。',
        example: '例：設「2 倍以上」，五檔委買共 1,000 張、委賣共 500 張以下就成立，代表排隊買的人多很多。',
        fields: [CMP, { key: 'ratio', type: 'number', label: '委買是委賣的', unit: '倍', min: 0.01, max: 100, step: 0.5, decimals: 2 }, HOLD],
        defaults: { cmp: 'gte', ratio: '2', holdSec: '3' },
    },
    dayExtreme: {
        title: '創今天新高或新低',
        about: '成交價超過啟用之後看到的今天最高或最低價就成立。',
        example: '例：今天最高是 585 元，之後成交在 586 元就是創新高。開盤第一筆不算。',
        fields: [{ key: 'extreme', type: 'choice', label: '看哪一種', options: [{ value: 'high', label: '新高' }, { value: 'low', label: '新低' }] }],
        defaults: { extreme: 'high' },
    },
    dayVolume: {
        title: '今天的總成交量',
        about: '今天累計成交的張數到了就成立。',
        example: '例：設 10,000 張，今天累計成交滿一萬張就成立。',
        fields: [{ key: 'volume', type: 'number', label: '總量', unit: '張', min: 1, max: 99_999_999, step: 1_000, decimals: 0 }],
        defaults: { volume: '10000' },
    },
    atTime: {
        title: '指定時間',
        about: '到了這個時間就成立，以台北時間為準。',
        example: '例：設 09:30，時間一到就成立。晚了超過 60 秒（例如電腦剛好在睡眠）不會補送，會改成先問你。',
        fields: [{ key: 'date', type: 'date', label: '日期' }, { key: 'time', type: 'time', label: '時間' }],
        defaults: { date: '', time: '09:30' },
    },
    flatten: {
        title: '收盤前出清',
        about: '到了這個時間，把這檔股票賣掉。只會觸發一次。',
        example: '例：設 13:20，時間一到就把可賣的張數全部賣出。13:25 之後不收市價單，會改用跌停價掛出。',
        fields: [{ key: 'time', type: 'time', label: '時間' }],
        defaults: { time: '13:20' },
    },
};

/** 伺服器開放、而且這一版畫面會做的條件 */
export function enabledKinds(features: readonly FeatureId[], purpose: Purpose): BatchKind[] {
    const on = (k: BatchKind) => FIRST_BATCH_FEATURES.includes(k) && features.includes(k);
    if (purpose === 'flatten') return on('flatten') ? ['flatten'] : [];
    return (Object.keys(LEAF_SPECS) as BatchKind[]).filter(k => k !== 'flatten' && on(k));
}
export function maxLeaves(features: readonly FeatureId[], purpose: Purpose): number {
    return purpose !== 'flatten' && FIRST_BATCH_FEATURES.includes('and') && features.includes('and') ? MAX_LEAVES : 1;
}
/** 還沒開放的功能名稱（畫面只列出，不能選） */
export const closedFeatures = (features: readonly FeatureId[]): string[] =>
    FEATURES.filter(f => !FIRST_BATCH_FEATURES.includes(f) || !features.includes(f)).map(f => FEATURE_LABEL[f]);

// ---- 價格 ----

export function snapPrice(contract: ContractInfo, price: number, dir: 'near' | 'down' | 'up' = 'near'): number {
    const tick = tickSizeFor(contract, price);
    const n = price / tick;
    const k = dir === 'near' ? Math.round(n) : dir === 'down' ? Math.floor(n + 1e-9) : Math.ceil(n - 1e-9);
    return Number((k * tick).toFixed(2));
}
export function stepPrice(contract: ContractInfo | undefined, text: string, delta: 1 | -1, fallback: number | null): string {
    const cur = parseNumber(text) ?? fallback;
    if (cur === null) return text;
    if (!contract) return String(Math.max(0, cur + delta));
    // 往下跨級距時以下方的跳動單位計（100 → 99.9）
    const tick = tickSizeFor(contract, delta > 0 ? cur : Math.max(0.01, cur - 0.001));
    return String(Math.max(0.01, snapPrice(contract, cur + delta * tick)));
}
export function parseNumber(text: string): number | null {
    const t = text.replace(/,/g, '').trim();
    if (!/^\d*\.?\d+$|^\d+\.$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
}

function priceProblem(text: string, contract: ContractInfo | undefined): string | null {
    const p = parseNumber(text);
    if (p === null) return text.trim() ? '請輸入數字' : '請輸入價格';
    if (p <= 0) return '價格要大於 0';
    if (contract) {
        const near = snapPrice(contract, p);
        if (Math.abs(near - p) > 1e-6) {
            const [lo, hi] = [snapPrice(contract, p, 'down'), snapPrice(contract, p, 'up')];
            return `這個價位每一檔是 ${tickSizeFor(contract, p)} 元，請改成 ${priceText(lo)} 或 ${priceText(hi)}`;
        }
    }
    return null;
}
function numberProblem(text: string, s: Extract<FieldSpec, { type: 'number' }>): string | null {
    const n = parseNumber(text);
    if (n === null) return text.trim() ? '請輸入數字' : `請輸入${s.label}`;
    if (s.decimals === 0 && !Number.isInteger(n)) return '請輸入整數';
    if (Number(n.toFixed(s.decimals)) !== n) return `最多 ${s.decimals} 位小數`;
    if (n < s.min || n > s.max) return `請輸入 ${fmtInt(s.min)} 到 ${fmtInt(s.max)}${s.unit === '%' ? '%' : ` ${s.unit}`}`;
    return null;
}

// ---- 新表單 ----

const SESSION_OPEN = '09:00';
const SESSION_CLOSE = '13:30';

/** 今天還能不能監看；週末與收盤後改成下一個平日（沒有假日行事曆） */
export function defaultDay(now: number): { today: boolean; date: string } {
    const date = taipeiDate(now);
    if (!isWeekend(date) && taipeiTime(now) < SESSION_CLOSE) return { today: true, date };
    let next = addDays(date, 1);
    while (isWeekend(next)) next = addDays(next, 1);
    return { today: false, date: next };
}

export function newLeaf(kind: BatchKind, id: string, over: Record<string, string> = {}): LeafForm {
    return { id, kind, f: { ...LEAF_SPECS[kind].defaults, ...over } };
}
export function nextLeafId(leaves: readonly LeafForm[]): string {
    let n = 1;
    while (leaves.some(l => l.id === `c${n}`)) n++;
    return `c${n}`;
}

export function newForm(purpose: Purpose, now: number, seed: Partial<WizardForm> = {}): WizardForm {
    const day = defaultDay(now);
    const exit = purpose !== 'entry' && purpose !== 'custom';
    return {
        purpose,
        contract: null,
        accountKey: null,
        side: exit ? 'Sell' : 'Buy',
        all: exit,
        lots: '1',
        priceMode: exit ? 'market' : 'offset',
        ticks: '2',
        base: 'trigger',
        fixed: '',
        min: '',
        max: '',
        onFire: 'send',
        validity: day.today ? 'today' : 'date',
        date: day.date,
        note: '',
        ...seed,
        leaves: [purpose === 'flatten' ? newLeaf('flatten', 'c1') : newLeaf('price', 'c1', { mode: 'touchLte' })],
    };
}

/** 還沒填價格的欄位帶入預設，每個條件只帶一次（priced）：停損低 5%、停利高 5%，其他用目前價。last：null＝沒有成交，用參考價；undefined＝還不知道目前價，先不帶 */
export function fillDefaultPrices(form: WizardForm, contract: ContractInfo, last: number | null | undefined, now: number): WizardForm {
    const base = last === undefined ? null : last ?? (contract.reference > 0 ? contract.reference : null);
    const factor = (l: LeafForm) => (form.purpose === 'exit' && l.kind === 'price' ? (l.f.mode === 'touchGte' ? 1.05 : 0.95) : 1);
    let changed = false;
    const leaves = form.leaves.map(l => {
        const f = { ...l.f };
        const fill = base !== null && 'price' in f && !f.price && !l.priced;
        if (fill) f.price = String(snapPrice(contract, base * factor(l)));
        if (l.kind === 'atTime' && !f.date) f.date = defaultDay(now).date;
        if (f.price === l.f.price && f.date === l.f.date) return l;
        changed = true;
        return { ...l, f, ...(fill ? { priced: true as const } : {}) };
    });
    return changed ? { ...form, leaves } : form;
}

/** 既有條件 → 表單；這個版本的畫面做不出來的內容回 null（不可默默改掉） */
export function formFromPlan(plan: Plan): WizardForm | null {
    const leaves: LeafForm[] = [];
    for (const l of plan.rule.all) {
        const f = leafFields(l);
        if (!f || l.contract.code !== plan.contract.code) return null;
        leaves.push({ id: l.id, kind: l.kind as BatchKind, f, latchSec: l.latchSec });
    }
    const a = plan.action;
    if (leaves.length === 0 || a.lot !== FIRST_BATCH_SCOPE.lot || a.cond !== FIRST_BATCH_SCOPE.cond || a.daytradeShort || plan.protect || plan.group) return null;
    if ((a.side === 'Buy') !== (a.intent === 'entry')) return null;
    const p = a.price;
    const sign = a.side === 'Buy' ? 1 : -1;
    if (p.kind === 'limitOffset' && p.ticks * sign < 0) return null;
    if (p.kind === (a.side === 'Buy' ? 'limitDown' : 'limitUp')) return null;
    if (a.tif !== (p.kind === 'market' ? 'IOC' : 'ROD')) return null;
    return {
        purpose: leaves.length === 1 && leaves[0]!.kind === 'flatten' ? 'flatten' : 'custom',
        contract: plan.contract,
        accountKey: plan.account.key,
        leaves,
        side: a.side,
        all: a.quantity === 'allClosable',
        lots: a.quantity === 'allClosable' ? '1' : String(a.quantity),
        priceMode: p.kind === 'market' ? 'market' : p.kind === 'fixed' ? 'fixed' : p.kind === 'limitOffset' ? 'offset' : 'limit',
        ticks: p.kind === 'limitOffset' ? String(Math.abs(p.ticks)) : '2',
        base: p.kind === 'limitOffset' ? p.base : 'trigger',
        fixed: p.kind === 'fixed' ? String(p.price) : '',
        // action.guard 含系統自動加上的範圍，只帶回使用者自己填的
        min: plan.inputGuard.min === null ? '' : String(plan.inputGuard.min),
        max: plan.inputGuard.max === null ? '' : String(plan.inputGuard.max),
        onFire: plan.onFire,
        validity: plan.validity.kind,
        date: taipeiDate(plan.validity.endAt),
        note: plan.note,
    };
}
function leafFields(l: Leaf): Record<string, string> | null {
    switch (l.kind) {
        case 'price': return { mode: l.params.mode, price: String(l.params.price) };
        case 'changePct': {
            const { cmp, pct } = l.params;
            if (cmp === 'gte' ? pct <= 0 : pct >= 0) return null;
            return { dir: cmp === 'gte' ? 'up' : 'down', pct: String(Math.abs(pct)) };
        }
        case 'bookLevel': return { book: l.params.book, price: String(l.params.price), cmp: l.params.cmp, volume: String(l.params.volume), holdSec: String(l.params.holdSec) };
        case 'bookDrop': return { book: l.params.book, price: String(l.params.price), dropPct: String(l.params.dropPct), windowSec: String(l.params.windowSec), minBase: String(l.params.minBase) };
        case 'bookRatio': return { cmp: l.params.cmp, ratio: String(l.params.ratio), holdSec: String(l.params.holdSec) };
        case 'dayExtreme': return { extreme: l.params.extreme };
        case 'dayVolume': return { volume: String(l.params.volume) };
        case 'atTime': return { date: taipeiDate(l.params.at), time: taipeiTime(l.params.at) };
        case 'flatten': return { time: l.params.time };
        default: return null;
    }
}

// ---- 檢查 ----

export interface CheckContext {
    now: number;
    contract: ContractInfo | undefined;
    limits: Limits | null;
    /** 可賣張數；還不知道為 null */
    closableLots: number | null;
    /** 目前價（只用來提醒金額） */
    last: number | null;
}
export type Step = 'purpose' | 'rules' | 'action' | 'validity' | 'preview';
export const STEPS: readonly { id: Step; title: string }[] = [
    { id: 'purpose', title: '想做什麼' },
    { id: 'rules', title: '什麼時候' },
    { id: 'action', title: '怎麼下單' },
    { id: 'validity', title: '到什麼時候' },
    { id: 'preview', title: '確認內容' },
];
/** 欄位路徑 → 問題；路徑：`條件id.欄位` 或表單欄位名 */
export type Problems = Record<string, string>;

const lastDay = (ctx: CheckContext): string => addDays(taipeiDate(ctx.now), ctx.limits?.validityDays ?? 30);

function dayProblem(date: string, ctx: CheckContext): string | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '請選日期';
    if (date < taipeiDate(ctx.now)) return '日期已經過了';
    if (isWeekend(date)) return '週末沒有開盤，請選平日';
    if (date > lastDay(ctx)) return `最久只能設到 ${lastDay(ctx)}`;
    return null;
}

export function leafProblems(l: LeafForm, ctx: CheckContext): Problems {
    const out: Problems = {};
    for (const s of LEAF_SPECS[l.kind].fields) {
        const v = l.f[s.key] ?? '';
        let p: string | null = null;
        if (s.type === 'price') p = priceProblem(v, ctx.contract);
        else if (s.type === 'number') p = numberProblem(v, s);
        else if (s.type === 'date') p = dayProblem(v, ctx);
        else if (s.type === 'time') p = !/^\d{2}:\d{2}$/.test(v) ? '請選時間' : v < SESSION_OPEN || v >= SESSION_CLOSE ? '請選 09:00 到 13:29 之間（開盤時間內）' : null;
        else if (!s.options.some(o => o.value === v)) p = '請選一個';
        if (p) out[`${l.id}.${s.key}`] = p;
    }
    if (l.kind === 'atTime' && Object.keys(out).length === 0 && (taipeiEpoch(l.f.date!, l.f.time!) ?? 0) <= ctx.now) out[`${l.id}.time`] = '這個時間已經過了';
    return out;
}

export function stepProblems(form: WizardForm, step: Step, ctx: CheckContext): Problems {
    const out: Problems = {};
    if (step === 'purpose') {
        if (!form.contract) out.contract = '請先選一檔股票';
        if (!form.accountKey) out.accountKey = '請選帳戶';
    }
    if (step === 'rules') {
        if (form.leaves.length === 0) out.leaves = '至少要有一個條件';
        for (const l of form.leaves) Object.assign(out, leafProblems(l, ctx));
    }
    if (step === 'action') {
        if (form.side === 'Sell' && form.all && ctx.closableLots === 0) out.all = '目前沒有整張可以賣';
        if (!(form.side === 'Sell' && form.all)) {
            const n = parseNumber(form.lots);
            const max = ctx.limits?.lotsPerOrder ?? null;
            if (n === null || !Number.isInteger(n) || n < 1) out.lots = '請輸入 1 以上的整數';
            else if (max !== null && n > max) out.lots = `一次最多 ${fmtInt(max)} 張`;
            else if (form.side === 'Sell' && ctx.closableLots !== null && n > ctx.closableLots) out.lots = '超過目前可賣的張數';
        }
        if (form.priceMode === 'offset') {
            const n = parseNumber(form.ticks);
            if (n === null || !Number.isInteger(n) || n > 50) out.ticks = '請輸入 0 到 50 的整數';
        }
        if (form.priceMode === 'fixed') {
            const p = priceProblem(form.fixed, ctx.contract);
            if (p) out.fixed = p;
        }
        for (const k of ['min', 'max'] as const) {
            const p = form[k].trim() ? priceProblem(form[k], ctx.contract) : null;
            if (p) out[k] = p;
        }
        const [lo, hi] = [parseNumber(form.min), parseNumber(form.max)];
        if (!out.min && !out.max && lo !== null && hi !== null && lo > hi) out.max = '最高價要高於最低價';
        const fixed = form.priceMode === 'fixed' && !out.fixed ? parseNumber(form.fixed) : null;
        if (fixed !== null && !out.min && !out.max && ((lo !== null && fixed < lo) || (hi !== null && fixed > hi))) out.fixed = '限價不在你設的最低價和最高價之間';
    }
    if (step === 'validity') {
        const today = taipeiDate(ctx.now);
        const end = form.validity === 'today' ? today : form.date;
        if (form.validity === 'today' && !defaultDay(ctx.now).today) out.validity = '今天已經收盤，請選「指定日期」';
        if (form.validity === 'date') {
            const p = dayProblem(form.date, ctx);
            if (p) out.date = p;
        }
        if (!out.validity && !out.date) {
            const late = form.leaves.find(l => l.kind === 'atTime' && l.f.date! > end);
            if (late) out[form.validity === 'today' ? 'validity' : 'date'] = `條件設在 ${late.f.date}，有效期限要在那天以後`;
        }
    }
    return out;
}
/** 第一個還有問題的步驟；全部沒問題為 null */
export function firstBadStep(form: WizardForm, ctx: CheckContext): Step | null {
    return STEPS.find(s => Object.keys(stepProblems(form, s.id, ctx)).length > 0)?.id ?? null;
}

/** 今天的漲跌停；商品資料不是今天的、沒有漲跌停，或今天已經收盤時為 null（不拿來判斷） */
function todayLimits(ctx: CheckContext): { up: number; down: number } | null {
    const c = ctx.contract;
    if (!c || !hasPriceLimits(c) || !defaultDay(ctx.now).today) return null;
    if ((c.update_date ?? '').replace(/\D/g, '').slice(0, 8) !== taipeiDate(ctx.now).replace(/\D/g, '')) return null;
    return { up: c.limit_up, down: c.limit_down };
}
/** 這個條件只會在今天成立：期限到今天為止，而且沒有指定別天的時間 */
function onlyToday(form: WizardForm, ctx: CheckContext): boolean {
    const today = taipeiDate(ctx.now);
    return (form.validity === 'today' || form.date === today) && !form.leaves.some(l => l.kind === 'atTime' && l.f.date && l.f.date !== today);
}

export interface LimitFix {
    text: string;
    label: '改用漲停價' | '改用跌停價';
    /** 按下後填入的價格 */
    price: string;
}
/** 自己指定的委託價超出今天的漲跌停；不擋下一步，按了才改。不只今天有效的條件不用今天的漲跌停判斷 */
export function fixedPriceFix(form: WizardForm, ctx: CheckContext): LimitFix | null {
    const limits = form.priceMode === 'fixed' && onlyToday(form, ctx) ? todayLimits(ctx) : null;
    const p = limits && parseNumber(form.fixed);
    if (!limits || p === null || p <= 0 || (p <= limits.up && p >= limits.down)) return null;
    const high = p > limits.up;
    const word = high ? '漲停價' : '跌停價';
    const limit = high ? limits.up : limits.down;
    // 伺服器的規則（cond/core/pricing.ts）：買在漲停之上、賣在跌停之下改用停板價；反過來的價格交易所不收
    const result = high === (form.side === 'Buy') ? `條件成立時會改用 ${priceText(limit)} 元。` : '條件成立時不會直接送出，會先問你。';
    return { text: `${priceText(p)} 元${high ? '高於' : '低於'}今天的${word} ${priceText(limit)} 元。${result}`, label: `改用${word}`, price: String(limit) };
}

/** 不擋下一步、但要讓人知道的事 */
export function hints(form: WizardForm, step: Step, ctx: CheckContext): string[] {
    const out: string[] = [];
    const limits = step === 'rules' && onlyToday(form, ctx) ? todayLimits(ctx) : null;
    if (limits) {
        for (const l of form.leaves) {
            const p = parseNumber(l.f.price ?? '');
            if (p !== null && (p > limits.up || p < limits.down)) out.push(`${priceText(p)} 元超出今天的漲跌停範圍（${priceText(limits.down)}～${priceText(limits.up)}），今天不會成立。`);
        }
    }
    if (step === 'rules' && form.leaves.length > 1) {
        out.push('所有條件要同時成立才會下單。');
        if (form.leaves.some(l => (EVENT_LEAVES as readonly string[]).includes(l.kind))) out.push(`一瞬間發生的條件（新高新低、掛單變少）成立後會保留 ${LATCH_DEFAULT_SEC} 秒，等其他條件。`);
    }
    if (step === 'action') {
        const lots = form.side === 'Sell' && form.all ? ctx.closableLots : parseNumber(form.lots);
        const price = form.priceMode === 'fixed' ? parseNumber(form.fixed) : ctx.last;
        if (lots && price) {
            const amount = lots * 1000 * price;
            const over = form.side === 'Buy' && ctx.limits && amount > ctx.limits.amountPerOrder;
            out.push(`大約 ${fmtInt(Math.round(amount))} 元${over ? `，超過每筆買進上限 ${fmtInt(ctx.limits!.amountPerOrder)} 元，會無法建立` : ''}。`);
        }
        if (form.side === 'Sell' && form.min.trim()) out.push('設了最低價：跌得太快時，停損可能因此不會送出，會改成先問你。');
        if (form.side === 'Sell' && form.priceMode !== 'market') out.push('限價單不一定會成交，系統不會追價。');
    }
    if (step === 'validity' && (form.validity === 'date' && form.date > taipeiDate(ctx.now))) {
        out.push('跨日的條件遇到除權息（參考價改變）會先停住，要你打開 App 確認價位才會繼續，這段時間沒有保護。');
        if (form.leaves.some(l => l.kind === 'flatten')) out.push(FLATTEN_ONCE_TEXT);
    }
    return out;
}

// ---- 送出格式 ----

function leafParams(l: LeafForm): LeafParams[BatchKind] {
    const n = (k: string) => parseNumber(l.f[k] ?? '')!;
    const f = l.f;
    switch (l.kind) {
        case 'price': return { mode: f.mode as LeafParams['price']['mode'], price: n('price') };
        case 'changePct': return f.dir === 'up' ? { cmp: 'gte', pct: n('pct') } : { cmp: 'lte', pct: -n('pct') };
        case 'bookLevel': return { book: f.book as 'bid' | 'ask', price: n('price'), cmp: f.cmp as 'gte' | 'lte', volume: n('volume'), holdSec: n('holdSec') };
        case 'bookDrop': return { book: f.book as 'bid' | 'ask', price: n('price'), dropPct: n('dropPct'), windowSec: n('windowSec'), minBase: n('minBase') };
        case 'bookRatio': return { cmp: f.cmp as 'gte' | 'lte', ratio: n('ratio'), holdSec: n('holdSec') };
        case 'dayExtreme': return { extreme: f.extreme as 'high' | 'low' };
        case 'dayVolume': return { volume: n('volume') };
        case 'atTime': return { at: taipeiEpoch(f.date!, f.time!)! };
        case 'flatten': return { time: f.time! };
    }
}
function priceSpec(form: WizardForm): PriceSpec {
    const buy = form.side === 'Buy';
    switch (form.priceMode) {
        case 'market': return { kind: 'market' };
        case 'fixed': return { kind: 'fixed', price: parseNumber(form.fixed)! };
        case 'limit': return { kind: buy ? 'limitUp' : 'limitDown' };
        case 'offset': {
            const n = parseNumber(form.ticks)!;
            return { kind: 'limitOffset', base: form.base, ticks: buy || n === 0 ? n : -n };
        }
    }
}

/** 呼叫前必須確定 firstBadStep() 為 null */
export function toPlanInput(form: WizardForm): PlanInput {
    const contract = form.contract!;
    const sell = form.side === 'Sell';
    const guard = (t: string) => (t.trim() ? parseNumber(t) : null);
    return {
        accountKey: form.accountKey!,
        contract,
        rule: {
            all: form.leaves.map(l => ({
                id: l.id,
                kind: l.kind,
                contract,
                params: leafParams(l),
                latchSec: l.latchSec ?? ((EVENT_LEAVES as readonly string[]).includes(l.kind) ? LATCH_DEFAULT_SEC : 0),
            }) as Leaf),
        },
        onFire: form.onFire,
        action: {
            side: form.side,
            intent: sell ? 'exit' : 'entry',
            lot: FIRST_BATCH_SCOPE.lot,
            quantity: sell && form.all ? 'allClosable' : parseNumber(form.lots)!,
            cond: FIRST_BATCH_SCOPE.cond,
            daytradeShort: false,
            price: priceSpec(form),
            tif: form.priceMode === 'market' ? 'IOC' : 'ROD',
            guard: { min: guard(form.min), max: guard(form.max) },
        },
        validity: form.validity === 'today' ? { kind: 'today' } : { kind: 'date', date: form.date, session: 'day' },
        protect: null,
        note: form.note,
    };
}
