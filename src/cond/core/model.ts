// src/cond/core/model.ts — fork：伺服器端條件單的資料模型（引擎、API、手機共用）。
//
// 只有型別與常數：不做 I/O、不匯入上游模組。規則說明見 docs/fork/conditional-orders.md。
// 時間一律 epoch 毫秒；日期一律台北日期 'YYYY-MM-DD'；數量單位由 lot 決定（張／股／口）。

export const SCHEMA_VERSION = 1;

// ───────────────────────── 基本型別 ─────────────────────────

export type Env = 'simulation' | 'production';
export type Broker = 'sinopac' | 'esun';
export type Side = 'Buy' | 'Sell';
export type Intent = 'entry' | 'exit';
export type Lot = 'Common' | 'IntradayOdd' | 'Contract';
export type CreditCond = 'Cash' | 'MarginTrading' | 'ShortSelling';
export type Market = 'stock' | 'futures';

/** 狀態檔與日誌只留雜湊與末三碼；送單當下才向券商服務取完整帳戶比對 */
export interface AccountRef {
    broker: Broker;
    kind: 'S' | 'F';
    key: string;
    mask: string;
}

/** 連續月（R1／R2）在建立時換成實際月份，之後不變 */
export interface ContractRef {
    securityType: 'STK' | 'FUT' | 'OPT' | 'IND';
    exchange: string;
    code: string;
    targetCode: string | null;
    name: string;
}

/** 同一部位的出場共用保留量，也是與瀏覽器觸價單互斥的比對單位 */
export interface PositionKey {
    env: Env;
    accountKey: string;
    /** 期權用實際月份代碼 */
    code: string;
    cond: CreditCond;
    /** 平掉這個部位的委託方向 */
    exitSide: Side;
}

// ───────────────────────── 功能清單 ─────────────────────────

/** 對使用者承諾的 20 項：16 種條件與 4 種組合 */
export const FEATURES = [
    'bookLevel', 'bookDrop', 'bookRatio', 'price', 'changePct', 'trailing', 'limitOpen', 'largeTrade',
    'burst', 'dayExtreme', 'vwap', 'flatten', 'atTime', 'dayVolume', 'otherSymbol', 'positionPnl',
    'and', 'oco', 'protect', 'ladder',
] as const;
export type FeatureId = (typeof FEATURES)[number];

export const FEATURE_LABEL: Readonly<Record<FeatureId, string>> = {
    bookLevel: '某價位委買／委賣量',
    bookDrop: '某價位掛單量快速減少',
    bookRatio: '五檔委買委賣比',
    price: '到價／突破／跌破',
    changePct: '漲跌幅',
    trailing: '移動停利',
    limitOpen: '漲停或跌停打開',
    largeTrade: '單筆大單',
    burst: '短時間爆量',
    dayExtreme: '創今日新高／新低',
    vwap: '站上或跌破當日均價',
    flatten: '收盤前自動出清',
    atTime: '指定時間',
    dayVolume: '當日總量',
    otherSymbol: '看大盤或其他商品',
    positionPnl: '持倉損益',
    and: '多條件同時成立',
    oco: '停損停利二擇一',
    protect: '成交後自動帶停損停利',
    ladder: '分批進出',
};

/** 第一批啟用的功能；其餘在建立時回 FEATURE_NOT_ENABLED */
export const FIRST_BATCH_FEATURES: readonly FeatureId[] = [
    'bookLevel', 'bookDrop', 'bookRatio', 'price', 'changePct', 'dayExtreme', 'flatten', 'atTime', 'dayVolume', 'and',
];

/** 第一批的其他範圍限制 */
export const FIRST_BATCH_SCOPE = {
    env: 'simulation',
    broker: 'sinopac',
    securityType: 'STK',
    lot: 'Common',
    cond: 'Cash',
} as const satisfies { env: Env; broker: Broker; securityType: ContractRef['securityType']; lot: Lot; cond: CreditCond };

// ───────────────────────── 條件 ─────────────────────────

export type Cmp = 'gte' | 'lte';

export interface LeafParams {
    /** 價位不在五檔內為不知道；優於最佳一檔時見 askFirst */
    bookLevel: { book: 'bid' | 'ask'; price: number; cmp: Cmp; volume: number; holdSec: number };
    bookDrop: { book: 'bid' | 'ask'; price: number; dropPct: number; windowSec: number; minBase: number };
    /** 五檔委買總量 ÷ 委賣總量 */
    bookRatio: { cmp: Cmp; ratio: number; holdSec: number };
    /** touch：到價（只看目前在哪一側）；crossUp／crossDown：先看過另一側才算 */
    price: { mode: 'touchGte' | 'touchLte' | 'crossUp' | 'crossDown'; price: number };
    changePct: { cmp: Cmp; pct: number };
    trailing: { activateAt: number | null; giveback: { kind: 'points' | 'pct'; value: number }; direction: 'fromHigh' | 'fromLow' };
    limitOpen: { limit: 'up' | 'down' };
    largeTrade: { volume: number; tickSide: 'outer' | 'inner' | 'any' };
    burst: { volume: number; windowSec: number };
    dayExtreme: { extreme: 'high' | 'low' };
    vwap: { mode: 'crossUp' | 'crossDown' };
    /** time 為台北時間 'HH:mm' */
    flatten: { time: string };
    atTime: { at: number };
    dayVolume: { volume: number };
    /** 毛損益，未扣手續費與稅 */
    positionPnl: { cmp: Cmp; unit: 'amount' | 'pct'; value: number };
}
export type LeafKind = keyof LeafParams;

/** contract 與 Plan 的商品不同時需要 otherSymbol */
export type Leaf = {
    [K in LeafKind]: { id: string; kind: K; contract: ContractRef; params: LeafParams[K]; latchSec: number };
}[LeafKind];

/** 瞬間成立的條件：AND 時以 latchSec 維持，缺口後要重新建立基準 */
export const EVENT_LEAVES: readonly LeafKind[] = ['bookDrop', 'trailing', 'limitOpen', 'largeTrade', 'burst', 'dayExtreme', 'vwap'];

export type Tri = 'true' | 'false' | 'unknown';

/** askFirst：條件成立但只能先問使用者，不可自動送單；AND 中任一個為 askFirst 就整組先問 */
export interface LeafResult {
    leafId: string;
    value: Tri;
    askFirst: ReasonCode | null;
    /** 目前值（畫面用） */
    observed: number | null;
    /** 不知道的原因 */
    reason: ReasonCode | null;
    /** 判斷所依據的行情時間 */
    asOf: number | null;
}

// ───────────────────────── 動作與計畫 ─────────────────────────

export type PriceSpec =
    | { kind: 'limitOffset'; base: 'trigger' | 'last' | 'bid1' | 'ask1'; ticks: number }
    | { kind: 'fixed'; price: number }
    | { kind: 'market' }
    | { kind: 'limitUp' }
    | { kind: 'limitDown' };

export interface PriceGuard { min: number | null; max: number | null }

export interface Action {
    side: Side;
    intent: Intent;
    lot: Lot;
    quantity: number | 'allClosable';
    cond: CreditCond;
    daytradeShort: boolean;
    price: PriceSpec;
    tif: 'ROD' | 'IOC' | 'FOK';
    guard: PriceGuard;
}

export interface Validity {
    kind: 'today' | 'date';
    /** 建立時就算好的絕對時間 */
    endAt: number;
    /** 期權：到日盤收或夜盤收；股票固定 day */
    session: 'day' | 'night';
}

export interface Offset { kind: 'price' | 'points' | 'pct'; value: number }

export interface ProtectSpec {
    stop: Offset | null;
    take: Offset | null;
    trail: Offset | null;
    exitPrice: PriceSpec;
}

export type GroupRef =
    | { kind: 'oco'; id: string }
    | { kind: 'ladder'; id: string; index: number }
    /** 由進場成交產生的停損停利；parentPlanId 是進場單 */
    | { kind: 'protect'; id: string; parentPlanId: string };

/** 使用者填寫的內容；帳戶以 key 指定 */
export interface PlanInput {
    accountKey: string;
    contract: ContractRef;
    rule: { all: Leaf[] };
    onFire: 'send' | 'ask';
    action: Action;
    validity: { kind: 'today' } | { kind: 'date'; date: string; session: 'day' | 'night' };
    protect: ProtectSpec | null;
    note: string;
}

// ───────────────────────── Plan 狀態 ─────────────────────────

/**
 * Plan 維度：條件目前在做什麼。委託成交到哪裡是另一個維度（OrderProgress）。
 * firing：已有 intent；直到全部 leg 終結才成為 done。
 */
export type PlanStatus =
    | 'draft' | 'armed' | 'paused' | 'held' | 'suspended' | 'needsConfirm' | 'firing'
    | 'done' | 'expired' | 'cancelled';

export const PLAN_STATUS_LABEL: Readonly<Record<PlanStatus, string>> = {
    draft: '草稿',
    armed: '監看中',
    paused: '已暫停',
    held: '暫時無法監看',
    suspended: '等待另一邊結果',
    needsConfirm: '需要你確認',
    firing: '已觸發',
    done: '已結束',
    expired: '已到期',
    cancelled: '已取消',
};

/** firing 不可回到 armed：每個 Plan 最多觸發一次 */
export const PLAN_TRANSITIONS: Readonly<Record<PlanStatus, readonly PlanStatus[]>> = {
    draft: ['armed', 'cancelled'],
    armed: ['paused', 'held', 'suspended', 'needsConfirm', 'firing', 'expired', 'cancelled'],
    paused: ['armed', 'held', 'needsConfirm', 'suspended', 'expired', 'cancelled'],
    held: ['armed', 'paused', 'needsConfirm', 'suspended', 'expired', 'cancelled'],
    suspended: ['armed', 'needsConfirm', 'held', 'paused', 'expired', 'cancelled'],
    // 全部暫停時維持 needsConfirm，只是不能確認
    needsConfirm: ['firing', 'suspended', 'expired', 'cancelled'],
    // 出場單確定未送出時回到 needsConfirm；由使用者決定，不自動重試
    firing: ['done', 'needsConfirm'],
    done: [],
    expired: [],
    cancelled: [],
};

export type DoneResult = 'filled' | 'partial' | 'none' | 'refused' | 'notSent' | 'closedUnknown' | 'shadow';

export const DONE_RESULT_LABEL: Readonly<Record<DoneResult, string>> = {
    filled: '全部成交',
    partial: '部分成交',
    none: '未成交',
    refused: '被拒絕',
    notSent: '未送出',
    closedUnknown: '結果不明，已結案',
    shadow: '已觸發，沒有送單',
};

export interface Plan {
    id: string;
    rev: number;
    env: Env;
    account: AccountRef;
    contract: ContractRef;
    status: PlanStatus;
    reason: ReasonCode | null;
    /** needsConfirm 的期限；收盤成交才觸發時會晚於 validity.endAt */
    askUntil: number | null;
    result: DoneResult | null;
    validity: Validity;
    rule: { all: Leaf[] };
    onFire: 'send' | 'ask';
    action: Action;
    protect: ProtectSpec | null;
    group: GroupRef | null;
    replaces: string | null;
    note: string;
    /** 使用者滑動確認的內容雜湊 */
    digest: string;
    createdAt: number;
    updatedAt: number;
    /** 使用者自己填的價格範圍；action.guard 可能是系統自動加上的，修改時只帶回這一份 */
    inputGuard: PriceGuard;
    /** 結束後才發生、需要使用者看過的事（例如判定未送出的委託後來出現）；按「我知道了」後清除 */
    alert: ReasonCode | null;
    /** 跨日比對參考價用（除權息）；沒有觀察到收盤為 null */
    lastClose: { date: string; price: number } | null;
    /** 恢復監看後還沒以行情判斷過的缺口，重啟後仍要先問；舊紀錄沒有這個欄位 */
    unjudgedGap?: { kinds: GapKind[]; from: number; to: number } | null;
}

// ───────────────────────── 送單與委託狀態 ─────────────────────────

/** 唯一鍵 `${planId}#${attempt}#${legNo}`；attempt 只在使用者確認重新送出時加一 */
export type IntentKey = string;

/**
 * 送出維度。prepared → dispatchStarted → 其餘；dispatchStarted 先 fsync 才呼叫券商，
 * 所以重啟時停在 prepared 可判定未送出，停在 dispatchStarted 一律 unknown。
 */
export type DispatchStatus =
    | 'prepared' | 'dispatchStarted' | 'accepted' | 'refused' | 'notSent' | 'unknown'
    | 'closedNotSent' | 'shadow';

export const DISPATCH_TRANSITIONS: Readonly<Record<DispatchStatus, readonly DispatchStatus[]>> = {
    prepared: ['dispatchStarted', 'notSent', 'shadow'],
    dispatchStarted: ['accepted', 'refused', 'notSent', 'unknown'],
    accepted: [],
    // 回報可能推翻先前的判斷：找到標記相符的委託就改成 accepted
    refused: ['accepted'],
    notSent: ['accepted'],
    unknown: ['accepted', 'refused', 'notSent', 'closedNotSent'],
    closedNotSent: ['accepted'],
    shadow: [],
};

/** trade_id 只在同一個 sidecar instance 內有效；換 instance 後以標記＋seqno／ordno 接回 */
export interface OrderRef {
    broker: Broker;
    tradeId: string | null;
    instanceId: string | null;
    seqno: string | null;
    ordno: string | null;
    orderDate: string;
}

/** 早到的回報、送單回應、委託清單都以 max／or 合併，順序不影響結果 */
export interface OrderProgress {
    filled: number;
    cancelled: number;
    /** 成交明細的鍵見 fillKey */
    fills: Record<string, { quantity: number; price: number; at: number }>;
    /** 一旦為 true 不可改回 */
    terminal: boolean;
    terminalKind: 'filled' | 'cancelled' | 'refusedLater' | 'expired' | null;
    /** 券商回「預約單」：立即警示 */
    reserved: boolean;
}

/** 成交去重；ordno 還沒到的成交先暫存，不計入 */
export const fillKey = (accountKey: string, tradingDay: string, ordno: string, exchangeSeq: string): string =>
    `${accountKey}|${tradingDay}|${ordno}|${exchangeSeq}`;

export interface ResolvedOrder {
    contract: ContractRef;
    side: Side;
    lot: Lot;
    quantity: number;
    cond: CreditCond;
    daytradeShort: boolean;
    priceType: 'LMT' | 'MKT';
    price: number;
    tif: 'ROD' | 'IOC' | 'FOK';
    /** 期權出場固定 Cover */
    ocType: 'New' | 'Cover' | null;
}

export interface SendIntent {
    key: IntentKey;
    planId: string;
    attempt: number;
    legNo: number;
    intent: Intent;
    position: PositionKey;
    order: ResolvedOrder;
    /** 永豐股票 custom_field：'c'＋5 碼 base36；沒有可用標記的券商為 null */
    tag: string | null;
    epoch: number;
    instanceId: string;
    /** 當時已存在的同類委託，不可當成這一筆 */
    knownOrders: string[];
    dispatch: DispatchStatus;
    ref: OrderRef | null;
    progress: OrderProgress;
    error: { code: string; message: string } | null;
    preparedAt: number;
    dispatchedAt: number | null;
    /** 結案「沒有送出」後仍監看標記到這個時間 */
    watchTagUntil: number | null;
}

/** 刪單也只送一次；unknown 時不可送停損，等委託終結 */
export interface CancelIntent {
    key: string;
    intentKey: IntentKey;
    cause: 'user' | 'ocoSwitch';
    status: 'prepared' | 'dispatchStarted' | 'accepted' | 'refused' | 'notSent' | 'unknown' | 'confirmed';
    at: number;
}

/**
 * OCO 換邊：停利委託在場上時停損觸發，要先刪單、確認已刪，再以剩餘量送停損。
 * 刪單期間又成交就扣掉；刪單結果不明時不送，轉 needsConfirm。
 */
export interface OcoGroup {
    id: string;
    planIds: [string, string];
    phase: 'watching' | 'oneSideWorking' | 'cancelling' | 'sendingRemainder' | 'closed';
    activePlanId: string | null;
    pendingPlanId: string | null;
    totalQuantity: number;
    filled: number;
}

// ───────────────────────── 保留帳 ─────────────────────────

/**
 * 每個 intent 只佔一列。
 * 佔用量 ＝ 未終結的剩餘量（未對上委託者算全量）＋ 已成交但庫存快照還沒反映的量。
 */
export interface ReservationEntry {
    /** 本列所有數量以股（股票）或口（期權）計，與庫存快照相同 */
    intentKey: IntentKey;
    position: PositionKey;
    requested: number;
    /** 已由標記或使用者指定對上委託 */
    matched: boolean;
    /** 對上後以委託清單的剩餘量計；未對上為 null（算全量） */
    listRemaining: number | null;
    fills: ReservedFill[];
    released: boolean;
}
/** 快照的「開始查詢時間」晚於 arrivedAt＋FILL_REFLECT_MS 才算已反映 */
export interface ReservedFill { key: string; quantity: number; arrivedAt: number }

export interface PositionSnapshot {
    position: PositionKey;
    /** 以股（股票）或口（期權）計 */
    quantity: number;
    cost: number | null;
    queryStartedAt: number;
    receivedAt: number;
}

export interface ClosableQuote {
    position: PositionKey;
    held: number | null;
    /** 其他來源（手動、瀏覽器）的在途同方向委託剩餘量 */
    otherWorking: number;
    engineReserved: number;
    available: number | null;
    /** 不足一張、第一批不會賣出的股數 */
    oddShares: number;
}

// ───────────────────────── 行情與缺口 ─────────────────────────

export type GapKind = 'stream' | 'subscription' | 'instance' | 'maintenance' | 'sleep' | 'resume' | 'restart';

/** 多種缺口重疊時取聯集，並套用優先順序最高（數字最小）的規則 */
export const GAP_PRIORITY: Readonly<Record<GapKind, number>> = {
    instance: 0, restart: 0, maintenance: 1, sleep: 1, subscription: 2, stream: 3, resume: 4,
};

export interface FeedGap { kind: GapKind; from: number; to: number | null }

export interface FeedHealth {
    contract: ContractRef;
    channel: 'Tick' | 'BidAsk' | 'Quote';
    subscribed: Tri;
    lastEventAt: number | null;
    lastVerifiedAt: number | null;
    gap: FeedGap | null;
}

/** 正規化後的行情；數值已從字串轉為 number */
export type MarketEvent =
    | {
        type: 'trade'; code: string; at: number; close: number; volume: number; totalVolume: number;
        high: number; low: number; avgPrice: number; tickSide: 'outer' | 'inner' | 'unknown'; simulated: boolean;
    }
    | { type: 'book'; code: string; at: number; bids: BookLevel[]; asks: BookLevel[]; simulated: boolean }
    | { type: 'index'; code: string; at: number; close: number };
/** price 0 是市價委託量，不是價位 */
export interface BookLevel { price: number; volume: number }

export interface SessionInfo {
    tradingDay: string;
    reference: number | null;
    limitUp: number | null;
    limitDown: number | null;
    /** 參考價與前一日收盤不同（除權息）或前一日收盤未知 */
    referenceCheck: 'ok' | 'changed' | 'unknown';
    /** 今天已看過非試撮的真實成交 */
    tradedToday: boolean;
    /** 收盤後（13:35 起）才由快照讀到的當日收盤；date 為讀取當天。還沒讀到為 null */
    close?: { date: string; price: number } | null;
    phase: 'closed' | 'continuous' | 'closingAuction';
    /** 券商合約標示暫停交易；讀不到為 null（不可當成沒有暫停） */
    suspended: boolean | null;
}

// ───────────────────────── 核心介面（純函式） ─────────────────────────

export interface Gates {
    epoch: number;
    pausedAll: boolean;
    safeMode: boolean;
    send: SendMode;
    env: Env | null;
    instanceId: string | null;
    infoCheckedAt: number | null;
    webReachable: boolean;
    clockSkewMs: number | null;
}
/** 對應 COND_ENGINE_SEND；沒有正式環境的選項 */
export type SendMode = 'off' | 'simulation';

export interface EngineState {
    schema: typeof SCHEMA_VERSION;
    seq: number;
    plans: Record<string, Plan>;
    intents: Record<IntentKey, SendIntent>;
    cancels: Record<string, CancelIntent>;
    groups: Record<string, OcoGroup>;
    reservations: Record<IntentKey, ReservationEntry>;
    browsers: Record<string, BrowserDigest>;
    pausedAll: { on: boolean; reason: ReasonCode | null; at: number | null };
    entryStopped: { on: boolean; reason: ReasonCode | null };
}

/** 伺服器送進核心的事件；核心不讀時鐘，now 由外部給 */
export type CoreInput =
    | { type: 'market'; now: number; event: MarketEvent }
    | { type: 'session'; now: number; contract: ContractRef; info: SessionInfo }
    | { type: 'gapOpened' | 'gapClosed'; now: number; contract: ContractRef | null; gap: FeedGap }
    | { type: 'feedVerified'; now: number; contract: ContractRef; bookFresh: boolean; bookConfirmed: boolean }
    | { type: 'positions'; now: number; snapshots: PositionSnapshot[] }
    | { type: 'gates'; now: number; gates: Gates }
    | { type: 'clock'; now: number }
    | { type: 'command'; now: number; command: CoreCommand }
    | { type: 'dispatchResult'; now: number; intentKey: IntentKey; outcome: DispatchOutcome }
    /** 刪單進度；confirmed 只由回報或委託清單證明 */
    | { type: 'cancelProgress'; now: number; cancelKey: string; status: 'dispatchStarted' | 'accepted' | 'refused' | 'notSent' | 'unknown' }
    | { type: 'orderReport'; now: number; report: OrderReport }
    | { type: 'orderList'; now: number; instanceId: string; refreshed: boolean; rows: OrderRow[] };

export type CoreCommand =
    | { op: 'arm'; draftId: string; plans: Plan[] }
    | { op: 'pause' | 'resume' | 'cancel'; planId: string }
    | { op: 'confirm'; planId: string }
    | { op: 'cancelOrder'; intentKey: IntentKey }
    | { op: 'acknowledge'; planId: string }
    | { op: 'resolve'; intentKey: IntentKey; decision: ResolveDecision }
    | { op: 'pauseAll' | 'resumeAll'; reason: ReasonCode }
    | { op: 'browser'; digest: BrowserDigest }
    | { op: 'dismissBrowser'; clientId: string };

/** 核心要求伺服器做的事；伺服器依序執行，journal 必須先落盤 */
export type CoreEffect =
    | { type: 'journal'; events: JournalBody[] }
    /** 條件成立或使用者已確認：伺服器讀完資料後呼叫 core.prepare() */
    | { type: 'prepare'; planId: string; attempt: number; priority: Intent }
    /** intent 已落盤：伺服器排隊後呼叫 core.startDispatch() */
    | { type: 'dispatch'; intentKeys: IntentKey[]; priority: Intent }
    | { type: 'cancelOrder'; cancelKey: string }
    | { type: 'reconcile'; intentKeys: IntentKey[] }
    | { type: 'watch'; contracts: ContractRef[] };

export interface StepResult { effects: CoreEffect[] }
/** 函式介面見 contract.ts */

export type DispatchOutcome =
    | { status: 'accepted'; ref: OrderRef; reserved: boolean; instanceId: string }
    | { status: 'refused' | 'notSent' | 'unknown'; code: string; message: string; ref: OrderRef | null }
    | { status: 'shadow' };

/** 即時回報；eventId 用於回報去重 */
export interface OrderReport {
    eventId: string | null;
    instanceId: string;
    accountKey: string;
    kind: 'order' | 'deal' | 'cancel' | 'refused';
    tag: string | null;
    ref: OrderRef;
    fill: { exchangeSeq: string; quantity: number; price: number; at: number } | null;
}

/** 委託清單的一列 */
export interface OrderRow {
    ref: OrderRef;
    accountKey: string;
    tag: string | null;
    code: string;
    side: Side;
    lot: Lot;
    price: number;
    quantity: number;
    filled: number;
    cancelled: number;
    terminal: boolean;
    placedAt: number | null;
}

/** 對帳：只有標記唯一相符才自動接上；內容相同只列候選，由使用者指定 */
export type ReconcileResult =
    | { kind: 'matched'; row: OrderRow }
    | { kind: 'candidates'; rows: OrderRow[] }
    | { kind: 'none' };

// ───────────────────────── 與瀏覽器並存 ─────────────────────────

export interface BrowserExit {
    id: string;
    source: 'trigger' | 'bracket' | 'flatten' | 'pending';
    env: Env;
    accountKey: string;
    /** null：整個帳戶（收盤前平倉） */
    code: string | null;
    side: Side | null;
    lot: Lot | null;
    /** null：期權或無法判斷，視為可能是同一部位 */
    cond: CreditCond | null;
}

/** 引擎持久保存最後一份摘要；租約過期不代表衝突解除 */
export interface BrowserDigest {
    clientId: string;
    label: string;
    locked: boolean;
    /** 當日虧損達上限：只停進場，出場照常；當日收盤後失效 */
    entryBlocked: boolean;
    /** null：這個頁面看不到觸價單（手機），不是「沒有」 */
    exits: BrowserExit[] | null;
    receivedAt: number;
    leaseUntil: number;
}

// ───────────────────────── journal ─────────────────────────

export type JournalBody =
    | { t: 'epoch'; epoch: number; bootId: string }
    | { t: 'planArmed'; plan: Plan }
    | { t: 'planStatus'; planId: string; rev: number; from: PlanStatus; to: PlanStatus; reason: ReasonCode | null; result: DoneResult | null }
    | { t: 'planFired'; planId: string; at: number; leaves: LeafResult[] }
    /** 同一次觸發的全部 leg 與 OCO 另一邊的狀態在同一筆 */
    | { t: 'intentsPrepared'; intents: SendIntent[]; reservations: ReservationEntry[]; suspend: string[] }
    | { t: 'dispatchStarted'; intentKey: IntentKey; at: number }
    | { t: 'dispatchResult'; intentKey: IntentKey; outcome: DispatchOutcome }
    | { t: 'orderMatched'; intentKey: IntentKey; ref: OrderRef; by: 'response' | 'tag' | 'user' }
    | { t: 'orderProgress'; intentKey: IntentKey; progress: OrderProgress }
    | { t: 'resolved'; intentKey: IntentKey; decision: ResolveDecision }
    | { t: 'cancel'; cancel: CancelIntent }
    | { t: 'group'; group: OcoGroup }
    | { t: 'reservation'; entry: ReservationEntry }
    | { t: 'extreme'; planId: string; leafId: string; value: number; at: number }
    | { t: 'lastClose'; planId: string; date: string; price: number }
    | { t: 'unjudgedGap'; planId: string; gap: NonNullable<Plan['unjudgedGap']> | null }
    | { t: 'pauseAll'; on: boolean; reason: ReasonCode }
    | { t: 'entryStopped'; on: boolean; reason: ReasonCode }
    | { t: 'browser'; digest: BrowserDigest }
    | { t: 'browserDismissed'; clientId: string }
    /** 清除早已結束且沒有不明委託的條件與 intent；歷程仍在 journal */
    | { t: 'pruned'; planIds: string[] }
    /** null：使用者已看過 */
    | { t: 'alert'; planId: string; reason: ReasonCode | null }
    | { t: 'note'; planId: string | null; reason: ReasonCode };

/** 一行一筆；crc 涵蓋其餘欄位 */
export interface JournalRecord { v: typeof SCHEMA_VERSION; seq: number; epoch: number; at: number; body: JournalBody; crc: string }

// ───────────────────────── 限制 ─────────────────────────

export interface Limits {
    lotsPerOrder: number;
    oddSharesPerOrder: number;
    contractsPerOrder: number;
    /** 只限制進場 */
    amountPerOrder: number;
    entriesPerDay: number;
    entryAmountPerDay: number;
    exitsPerDay: number;
    sendsPerSymbolPerMinute: number;
    activePlans: number;
    watchedSymbols: number;
    validityDays: number;
    entryGuardPct: number;
}
export const DEFAULT_LIMITS: Limits = {
    lotsPerOrder: 10,
    oddSharesPerOrder: 999,
    contractsPerOrder: 5,
    amountPerOrder: 1_000_000,
    entriesPerDay: 20,
    entryAmountPerDay: 3_000_000,
    exitsPerDay: 200,
    sendsPerSymbolPerMinute: 3,
    activePlans: 30,
    watchedSymbols: 20,
    validityDays: 30,
    entryGuardPct: 2,
};

export const MAX_LEAVES = 4;
export const DRAFT_TTL_MS = 5 * 60_000;
export const CONFIRM_TTL_MS = 30_000;
export const LONG_GAP_MS = 60_000;
export const FEED_VERIFY_MS = 5_000;
/** 券商在成交後短時間內仍可能回舊庫存 */
export const FILL_REFLECT_MS = 1_000;
/** 送出前 /info 核對的最長有效時間 */
export const INFO_FRESH_MS = 2_000;
export const LEASE_TTL_MS = 90_000;
export const CLOCK_SKEW_MS = 5_000;
export const LATCH_DEFAULT_SEC = 5;
/** 已結束的條件保留這麼久才清除 */
export const PRUNE_AFTER_MS = 30 * 24 * 3_600_000;

// ───────────────────────── 原因代碼 ─────────────────────────

/** 狀態、歷程與畫面共用；needsAction 的項目列在「需要你處理」 */
export const REASONS = {
    askFirst: { text: '你設定觸發後先問', needsAction: true },
    crossedInGap: { text: '行情中斷期間已到價，沒有自動送出', needsAction: true },
    guardExceeded: { text: '價格超出你設定的範圍', needsAction: true },
    levelEmpty: { text: '這個價位已沒有掛單，請確認是否送出', needsAction: true },
    closingTrade: { text: '收盤成交才觸發，今天無法送出；下一個交易日開盤後才能確認', needsAction: true },
    lateTime: { text: '超過指定時間 60 秒，沒有自動送出', needsAction: true },
    limitReached: { text: '達到單日或頻率上限', needsAction: true },
    positionOccupied: { text: '庫存都被其他賣單占用，出場單沒有送出；請刪除其他賣單後再確認', needsAction: true },
    ordersUnreadable: { text: '讀不到委託清單，沒有自動送出', needsAction: true },
    positionUnknown: { text: '讀不到庫存，無法確認可賣數量', needsAction: true },
    exitNotSent: { text: '出場單沒有送出，部位可能沒有保護', needsAction: true },
    exitUnfilled: { text: '出場單沒有全部成交，剩餘的部位沒有保護；請確認是否再送一次', needsAction: true },
    exitRefused: { text: '出場單被拒絕，部位可能沒有保護', needsAction: true },
    unknownOutcome: { text: '委託可能已成立，請先核對；系統不會重送', needsAction: true },
    lateOrderFound: { text: '先前結案為沒有送出的委託後來出現了，請核對', needsAction: true },
    reservedOrder: { text: '券商收成預約單，請確認是否要保留', needsAction: true },
    lateFill: { text: '出場後才收到的進場成交，這部分沒有保護', needsAction: true },
    cancelUnknown: { text: '刪單結果不明，另一邊沒有送出', needsAction: true },
    referenceChanged: { text: '參考價與前一日收盤不符（可能除權息），請確認價位後恢復', needsAction: true },
    browserConflict: { text: '瀏覽器已有同一部位的停損停利，請選擇保留哪一邊', needsAction: true },
    safeMode: { text: '狀態檔異常，已停止送單', needsAction: true },
    entryStopped: { text: '連續被拒絕，已停止進場', needsAction: true },
    instanceChanged: { text: '行情與下單服務重新啟動，已全部暫停', needsAction: true },

    entryBlocked: { text: '當日虧損達上限，已停止進場；停損停利照常', needsAction: false },
    userPaused: { text: '你已暫停', needsAction: false },
    pausedAll: { text: '全部暫停中', needsAction: false },
    riskLocked: { text: '風控鎖單，已全部暫停', needsAction: false },
    envMismatch: { text: '目前的環境與建立時不同', needsAction: false },
    accountMissing: { text: '找不到建立時的帳戶', needsAction: false },
    feedDown: { text: '行情中斷，暫停判斷', needsAction: false },
    webUnreachable: { text: '偵測不到網頁服務，已停止送單', needsAction: false },
    clockBad: { text: '電腦時間與行情時間差太多', needsAction: false },
    marketClosed: { text: '不在可送單的時段', needsAction: false },
    noTradeToday: { text: '今天還沒有真實成交', needsAction: false },
    suspended: { text: '商品暫停交易', needsAction: false },
    ocoWaiting: { text: '等待另一邊的委託結果', needsAction: false },
    ocoClosed: { text: '另一邊已完成', needsAction: false },
    noPosition: { text: '沒有可賣的數量', needsAction: false },
    reducedQuantity: { text: '庫存不足，改送可賣數量', needsAction: false },
    sendOff: { text: '測試模式：只記錄，不送單', needsAction: false },
    productionBlocked: { text: '目前版本只能在模擬環境送單', needsAction: false },
    planChanged: { text: '條件已被修改', needsAction: false },
    expired: { text: '超過有效期限', needsAction: false },

    levelOutOfBook: { text: '價位不在五檔內', needsAction: false },
    oneSideEmpty: { text: '五檔有一側沒有掛單', needsAction: false },
    waitOtherSide: { text: '等待價格先回到另一側', needsAction: false },
    warmingUp: { text: '資料還不夠，累積中', needsAction: false },
    noReference: { text: '沒有今天的參考價', needsAction: false },
    trialMatch: { text: '試撮中，不判斷', needsAction: false },
    staleBook: { text: '五檔太久沒有更新，等待核對', needsAction: false },
} as const satisfies Record<string, { text: string; needsAction: boolean }>;
export type ReasonCode = keyof typeof REASONS;

// ───────────────────────── HTTP API ─────────────────────────

export const API_ERRORS = {
    INVALID_INPUT: { http: 400, text: '欄位內容不正確' },
    FORBIDDEN: { http: 403, text: '沒有權限' },
    SEND_DISABLED: { http: 403, text: '伺服器尚未開放送單' },
    PRODUCTION_DISABLED: { http: 403, text: '目前版本只能在模擬環境使用' },
    EXPOSURE_BLOCKED: { http: 403, text: '網站開放給其他裝置但沒有設定密碼，只能查看、暫停與取消' },
    NOT_FOUND: { http: 404, text: '找不到這個條件' },
    DRAFT_EXPIRED: { http: 410, text: '草稿已過期，請重新建立' },
    REV_CONFLICT: { http: 409, text: '內容已更新，請重新整理' },
    DIGEST_MISMATCH: { http: 409, text: '內容與確認時不同，請重新確認' },
    CONFIRM_EXPIRED: { http: 409, text: '確認已逾時或已使用，請重新確認' },
    ENV_MISMATCH: { http: 409, text: '環境已切換，請重新確認' },
    ALREADY_DISPATCHED: { http: 409, text: '委託已在送出，無法取消；請到委託頁處理' },
    BAD_STATE: { http: 409, text: '目前的狀態不能做這個動作' },
    BROWSER_CONFLICT: { http: 409, text: '瀏覽器已有同一部位的停損停利' },
    FEATURE_NOT_ENABLED: { http: 422, text: '這個功能尚未開放' },
    LIMIT_EXCEEDED: { http: 422, text: '超過上限' },
    INSUFFICIENT_POSITION: { http: 422, text: '可賣數量不足' },
    /** detail.reason 是 ReasonCode；條件仍停在待確認 */
    CONFIRM_BLOCKED: { http: 422, text: '沒有送出，請看原因後再確認' },
    NOT_TRADABLE_NOW: { http: 422, text: '目前時段不能送出' },
    SAFE_MODE: { http: 503, text: '引擎狀態異常，只能查看' },
    FEED_UNAVAILABLE: { http: 503, text: '行情尚未就緒' },
} as const satisfies Record<string, { http: number; text: string }>;
export type ApiErrorCode = keyof typeof API_ERRORS;

export interface ApiError {
    error: { code: ApiErrorCode; message: string; field?: string; detail?: Record<string, string | number | boolean | null> };
}

/** 啟用前要逐項勾選的警告 */
export const WARNINGS = {
    alreadyTrue: '條件現在就已成立，啟用後會立刻觸發',
    oddSharesNotSold: '不足一張的零股不會賣出',
    noDaytrade: '這檔股票不能當沖，今天買進的部分今天賣不出去',
    limitMayNotFill: '限價單可能不會成交，系統不會追價',
    closingAuction: '13:25 之後不收市價單，會改用跌停價或漲停價限價送出',
    sharedPosition: '同一部位還有其他出場條件，合計不會賣超過庫存',
    askOnly: '選擇先問你：要打開 App 才看得到',
    shadowMode: '測試模式：只記錄，不會送單',
    askWhenEmpty: '掛單完全消失時會先問你，不會自動送單',
} as const;
export type WarningCode = keyof typeof WARNINGS;

export interface OrderPreview {
    plan: Plan;
    /** 給人看的一句話 */
    sentence: string;
    orders: ResolvedOrder[];
    worstAmount: number | null;
    leaves: LeafResult[];
    closable: ClosableQuote | null;
    warnings: WarningCode[];
}

export interface AccountView { account: AccountRef; env: Env | null; usable: boolean }

export interface EngineStatus {
    rev: number;
    /** 伺服器時間；畫面用來校正手機時鐘 */
    now: number;
    /** 啟動對帳與行情都就緒、正在判斷條件；false 時不可顯示成監看中 */
    ready: boolean;
    version: string;
    schema: typeof SCHEMA_VERSION;
    send: SendMode;
    env: Env | null;
    instanceId: string | null;
    /** 不是 loopback 又沒有密碼時，arm／resume／confirm 會被拒絕 */
    exposure: { bind: 'loopback' | 'network'; basicAuth: boolean; serverNames: boolean; writable: boolean };
    pausedAll: EngineState['pausedAll'];
    entryStopped: EngineState['entryStopped'];
    safeMode: boolean;
    webReachable: boolean;
    clockSkewMs: number | null;
    feed: FeedHealth[];
    limits: Limits;
    usage: { entriesToday: number; entryAmountToday: number; exitsToday: number; activePlans: number; watchedSymbols: number };
    features: FeatureId[];
    accounts: AccountView[];
    browsers: BrowserDigest[];
    /** 「需要你處理」的數量 */
    attention: number;
    /** 安全模式或停止送單時，可能失去保護的部位 */
    unprotected: PositionKey[];
}

export interface PlanView {
    plan: Plan;
    leaves: LeafResult[];
    intents: SendIntent[];
    cancels: CancelIntent[];
}
export interface HistoryItem { seq: number; at: number; planId: string | null; text: string; reason: ReasonCode | null }

export type ResolveDecision =
    | { result: 'found'; tradeId: string }
    | { result: 'notSent' };

export interface ConfirmOffer {
    planId: string;
    rev: number;
    env: Env;
    instanceId: string;
    orders: ResolvedOrder[];
    priceRange: { min: number; max: number };
    lastPrice: number | null;
    expiresAt: number;
    /** 綁定以上全部欄位，只能用一次 */
    confirmDigest: string;
}

type Empty = Record<string, never>;

/** 路徑 → 請求與回應；:id 由路徑帶入 */
export interface ApiRoutes {
    'GET /cond/v1/status': { req: Empty; res: EngineStatus };
    /** query：rev；沒有變動時 plans 為 null */
    'GET /cond/v1/plans': { req: { rev?: number }; res: { rev: number; plans: PlanView[] | null } };
    'GET /cond/v1/plans/:id': { req: Empty; res: PlanView & { history: HistoryItem[]; candidates: OrderRow[] } };
    'GET /cond/v1/events': { req: { after?: number }; res: { events: HistoryItem[]; next: number } };
    'GET /cond/v1/closable': { req: { accountKey: string; code: string }; res: ClosableQuote };
    /** requestId 相同時回同一份草稿 */
    'POST /cond/v1/drafts': {
        req: { requestId: string; plans: PlanInput[]; group: 'none' | 'oco' | 'ladder'; replaces: string | null };
        res: { draftId: string; digest: string; previews: OrderPreview[]; expiresAt: number };
    };
    'POST /cond/v1/drafts/:id/arm': { req: { digest: string; acknowledged: WarningCode[] }; res: { rev: number; planIds: string[] } };
    'POST /cond/v1/plans/:id/pause': { req: { rev: number }; res: PlanView };
    'POST /cond/v1/plans/:id/resume': { req: { rev: number; acknowledged: ReasonCode[] }; res: PlanView };
    'POST /cond/v1/plans/:id/cancel': { req: { rev: number }; res: PlanView };
    'POST /cond/v1/plans/:id/confirm-offer': { req: { rev: number }; res: ConfirmOffer };
    'POST /cond/v1/plans/:id/confirm': { req: { confirmDigest: string }; res: PlanView };
    /** 清除 plan.alert */
    'POST /cond/v1/plans/:id/acknowledge': { req: { rev: number }; res: PlanView };
    'POST /cond/v1/plans/:id/resolve': { req: { intentKey: IntentKey; decision: ResolveDecision }; res: PlanView };
    /** 刪除引擎送出且仍在場上的委託 */
    'POST /cond/v1/plans/:id/cancel-order': { req: { intentKey: IntentKey }; res: PlanView };
    /** alreadyDispatched：來不及攔下、已在送出或已在場上的條件 */
    'POST /cond/v1/pause-all': { req: { reason: 'userPaused' | 'riskLocked' }; res: { rev: number; paused: number; alreadyDispatched: string[] } };
    'POST /cond/v1/resume-all': { req: { rev: number }; res: { rev: number; resumed: number } };
    'POST /cond/v1/leases': {
        req: { clientId: string; label: string; locked: boolean; entryBlocked: boolean; exits: BrowserExit[] | null };
        res: { leaseUntil: number; watched: ContractRef[]; engineExits: PositionKey[]; conflicts: string[]; pausedAll: boolean; safeMode: boolean };
    };
    /** 使用者確認那個瀏覽器的停損停利已不存在 */
    'POST /cond/v1/browsers/:id/dismiss': { req: Empty; res: { rev: number } };
}
export type ApiRoute = keyof ApiRoutes;
export type ApiRequest<R extends ApiRoute> = ApiRoutes[R]['req'];
export type ApiResponse<R extends ApiRoute> = ApiRoutes[R]['res'];
