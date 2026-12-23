// src/cond/server/api-error.ts — fork：API 錯誤；代碼與 HTTP 狀態一律取自 model.ts 的 API_ERRORS。

import type { Failure } from '../core/contract';
import { API_ERRORS, type ApiError, type ApiErrorCode } from '../core/model';

export class ApiFailure extends Error {
    constructor(readonly code: ApiErrorCode, readonly field?: string, message?: string, readonly detail?: ApiError['error']['detail']) {
        super(message ?? API_ERRORS[code].text);
    }

    static from(failure: Failure): ApiFailure {
        return new ApiFailure(failure.code, failure.field, failure.message, failure.detail);
    }

    get status(): number { return API_ERRORS[this.code].http; }

    body(): ApiError {
        return { error: {
            code: this.code, message: this.message,
            ...(this.field ? { field: this.field } : {}),
            ...(this.detail ? { detail: this.detail } : {}),
        } };
    }
}
