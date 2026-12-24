// src/cond/core/contract.ts — fork：條件單核心與伺服器之間的函式介面。
//
// 核心（src/cond/core/index.ts 匯出 `core`）全部是同步純函式：不做 I/O、不讀時鐘、不產生亂數。
// 伺服器負責讀取、落盤與送出。順序固定為：
//   step() 判斷成立 → effect prepare → 伺服器讀完所有資料 → prepare()（同步、含閘門）
//   → journal fsync → 等速率 → startDispatch()（同步、再查閘門）→ journal fsync
//   → finalCheck() → 立刻送出一次 → step(dispatchResult)
// 每次回傳的 state 只有在同一批 journal effect 落盤成功後才可採用；落盤失敗就進入安全模式。

import type {
    AccountView, ApiErrorCode, CoreInput, ClosableQuote, ConfirmOffer, ContractRef, EngineState, FeatureId, Gates, HistoryItem,
    IntentKey, JournalRecord, LeafResult, Limits, OrderPreview, OrderRow, Plan, PlanInput, PlanView, PositionKey, PositionSnapshot,
    ReasonCode, SessionInfo, StepResult,
} from './model';

/** 只在記憶體：最新行情、滾動窗口、持續秒數、缺口、庫存快照。重啟後由行情重建 */
export interface CoreState<R = unknown> { engine: EngineState; runtime: R }

export interface CoreResult<R = unknown> { state: CoreState<R>; effects: StepResult['effects'] }

/** 建立草稿與報價時伺服器先讀好的資料 */
export interface ContractFacts {
    contract: ContractRef;
    session: SessionInfo;
    last: number | null;
    bid1: number | null;
    ask1: number | null;
    /** 只有明確 'Yes' 才算可當沖；讀不到為 null */
    dayTrade: boolean | null;
}

export interface DraftContext {
    now: number;
    gates: Gates;
    limits: Limits;
    features: readonly FeatureId[];
    accounts: AccountView[];
    contracts: ContractFacts[];
    positions: PositionSnapshot[] | null;
    orders: OrderRow[] | null;
    /** 依序取用，不足時核心要丟出例外 */
    ids: string[];
}

export type Failure = { ok: false; code: ApiErrorCode; field?: string; message?: string; detail?: Record<string, string | number | boolean | null> };

export interface PrepareFacts {
    now: number;
    gates: Gates;
    limits: Limits;
    contract: ContractFacts;
    /** null＝這次沒有讀到：出場用最近一次的資料，進場轉 needsConfirm */
    orders: OrderRow[] | null;
    positions: PositionSnapshot[] | null;
    /** 剛讀到庫存突然變成 0、還沒再讀一次確認：手上較早的庫存也不可拿來賣 */
    positionDoubtful?: boolean;
    /** 每個 leg 用一個；伺服器保證沒有用過 */
    tags: string[];
    /** 使用者確認後送出時帶入；價格超出 priceRange 就不送 */
    confirmed: ConfirmOffer | null;
}

export type StartResult<R = unknown> =
    | { ok: true; state: CoreState<R>; effects: StepResult['effects'] }
    /** 被擋下：state 與 effects 已包含 notSent 或 needsConfirm 的處理，一樣要落盤 */
    | { ok: false; reason: ReasonCode; state: CoreState<R>; effects: StepResult['effects'] };

// 用方法語法（雙變），讓 Core<自訂 runtime> 可以指定給 Core<unknown>
export interface Core<R = unknown> {
    initial(): CoreState<R>;
    /** 重播 journal；snapshot 也以 EngineState 還原後接著重播 */
    restore(engine: EngineState): CoreState<R>;
    applyJournal(state: CoreState<R>, record: JournalRecord): CoreState<R>;
    /** 重播完成後呼叫一次：prepared → notSent、dispatchStarted → unknown，並開啟 restart 缺口 */
    recover(state: CoreState<R>, now: number): CoreResult<R>;

    step(state: CoreState<R>, input: CoreInput): CoreResult<R>;

    /** 驗證並試算；成功時 plans 為 draft 狀態，digest 留空字串由伺服器填入 */
    buildDraft(
        state: CoreState<R>,
        input: { plans: PlanInput[]; group: 'none' | 'oco' | 'ladder'; replaces: string | null },
        ctx: DraftContext,
    ): { ok: true; plans: Plan[]; previews: OrderPreview[] } | Failure;
    /** 使用者確認內容的固定字串；伺服器取 SHA-256 作為 digest */
    canonicalPlan(plan: Plan): string;

    buildOffer(state: CoreState<R>, planId: string, ctx: DraftContext): { ok: true; offer: Omit<ConfirmOffer, 'confirmDigest'> } | Failure;

    /** 產生全部 leg 的 intent，或轉成 needsConfirm／done；intentKeys 為空表示沒有要送的 */
    prepare(state: CoreState<R>, planId: string, facts: PrepareFacts): CoreResult<R> & { intentKeys: IntentKey[] };
    /** 送出前最後一次可中止的檢查；成功時 effects 含 dispatchStarted */
    startDispatch(state: CoreState<R>, intentKey: IntentKey, facts: Pick<PrepareFacts, 'now' | 'gates' | 'limits' | 'contract'>): StartResult<R>;
    /** dispatchStarted 落盤後、呼叫券商前：只看全部暫停、環境、世代編號 */
    finalCheck(state: CoreState<R>, intentKey: IntentKey, gates: Gates): ReasonCode | null;

    leaves(state: CoreState<R>, planId: string, now: number): LeafResult[];
    view(state: CoreState<R>, planId: string, now: number): PlanView | null;
    closable(state: CoreState<R>, position: PositionKey, now: number): ClosableQuote;
    candidates(state: CoreState<R>, planId: string): OrderRow[];
    /** 目前需要行情的商品（含不同於 Plan 的條件商品） */
    watched(state: CoreState<R>): ContractRef[];
    unprotected(state: CoreState<R>): PositionKey[];
    /** journal 轉成給人看的歷程；不需要顯示的回 null */
    history(record: JournalRecord, engine: EngineState): HistoryItem | null;
}
