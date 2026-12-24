// src/mobile/lib/errors.ts — 手機版共用錯誤：確定沒有送出（mutationNotStarted）
//
// 規格 R6：錯誤一律分兩類呈現——
// - 確定未成立：err.mutationNotStarted === true → UI 顯示「未送出：{原因}」，可修改後重試
// - 結果未知：其餘所有錯誤 → 「結果未知：請到委託頁按『更新』核對，勿重送」，不提供重送按鈕
// 這裡只負責建立第一類錯誤；判斷沿用 src/lib 的 mutationNotStarted 旗標，不另立新旗標。

export type NotStartedError = Error & { mutationNotStarted: true };

/** 建立「確定沒有送出」的錯誤（UI 依 mutationNotStarted 顯示「未送出」） */
export function notStarted(message: string): NotStartedError {
    return Object.assign(new Error(message), { mutationNotStarted: true as const });
}

/**
 * 券商在 HTTP 回應裡就拒絕了這筆新單（不是送出前的檢查）：回傳委託編號（可能沒有）；不是就回 null。
 * 永豐回應 Failed 與玉山拒單帶 brokerRejected，伺服器的 400 帶 orderRefused，bridge 帶 outcome；
 * 分單平倉的零股腳被拒時原本的錯誤在 cause。
 */
export function brokerRejection(err: unknown): { orderId?: string } | null {
    const e = err as { brokerRejected?: unknown; orderRefused?: unknown; outcome?: unknown; orderId?: unknown; cause?: unknown } | null | undefined;
    if (typeof e !== 'object' || e === null) return null;
    if (e.brokerRejected === true || e.orderRefused === true || e.outcome === 'rejected') return typeof e.orderId === 'string' ? { orderId: e.orderId } : {};
    return e.cause === undefined ? null : brokerRejection(e.cause);
}

/** 錯誤是否為「確定沒有送出」；其餘一律視為結果未知 */
export function isNotStarted(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { mutationNotStarted?: unknown }).mutationNotStarted === true;
}
