// src/cond/core/history.ts — fork：journal 轉成給人看的歷程（純函式）。原因文字一律取自 REASONS。

import type { CancelIntent, DispatchOutcome, EngineState, HistoryItem, JournalRecord, ReasonCode } from './model';
import { DONE_RESULT_LABEL, PLAN_STATUS_LABEL, REASONS } from './model';
import { planSentence } from './draft';
import { own } from './reducer';

const OUTCOME: Readonly<Record<DispatchOutcome['status'], string>> = {
    accepted: '券商已接受委託',
    refused: '委託被拒絕',
    notSent: '委託沒有送出',
    unknown: '委託結果不明，系統不會重送',
    shadow: '測試模式：已觸發但沒有送單',
};

const CANCEL: Readonly<Record<CancelIntent['status'], string>> = {
    prepared: '準備刪單',
    dispatchStarted: '送出刪單',
    accepted: '券商已收到刪單，等待委託終結',
    refused: '刪單被拒絕，委託仍可能有效',
    notSent: '刪單沒有送出',
    unknown: '刪單結果不明，請核對委託',
    confirmed: '委託已終結',
};

export function historyOf(record: JournalRecord, engine: EngineState): HistoryItem | null {
    const { seq, at, body: b } = record;
    const item = (planId: string | null, text: string, reason: ReasonCode | null = null): HistoryItem => ({ seq, at, planId, text, reason });
    const byIntent = (key: string): string | null => own(engine.intents, key)?.planId ?? null;
    switch (b.t) {
        case 'planArmed': return item(b.plan.id, `已啟用：${planSentence(b.plan)}`);
        case 'planStatus': {
            const why = b.reason ? `：${REASONS[b.reason].text}` : '';
            const label = b.to === 'done' && b.result ? `已結束（${DONE_RESULT_LABEL[b.result]}）` : PLAN_STATUS_LABEL[b.to];
            return item(b.planId, `${label}${why}`, b.reason);
        }
        case 'planFired': return item(b.planId, '條件成立');
        case 'intentsPrepared': {
            const i = b.intents[0];
            if (!i) return null;
            const { side, priceType, price, quantity } = i.order;
            return item(i.planId, `準備送出：${side === 'Buy' ? '買進' : '賣出'} ${quantity} 張，${priceType === 'MKT' ? '市價' : `限價 ${price} 元`}`);
        }
        case 'dispatchStarted': return item(byIntent(b.intentKey), '送出委託');
        case 'dispatchResult': return item(byIntent(b.intentKey), OUTCOME[b.outcome.status]);
        case 'orderMatched':
            if (b.by === 'response') return null;
            return item(byIntent(b.intentKey), b.by === 'user' ? '已依你的指定對上委託' : '已依標記對上委託');
        case 'orderProgress': {
            const { filled, cancelled, terminal } = b.progress;
            return item(byIntent(b.intentKey), `委託更新：成交 ${filled} 張${cancelled > 0 ? `、刪單 ${cancelled} 張` : ''}${terminal ? '，委託已結束' : ''}`);
        }
        case 'resolved': return item(byIntent(b.intentKey), b.decision.result === 'found' ? '你已指定對應的委託' : '你已結案為沒有送出');
        case 'cancel': return item(byIntent(b.cancel.intentKey), CANCEL[b.cancel.status]);
        case 'pauseAll': return item(null, b.on ? `全部暫停：${REASONS[b.reason].text}` : '已恢復全部', b.on ? b.reason : null);
        case 'entryStopped': return item(null, b.on ? REASONS.entryStopped.text : '已恢復進場', b.on ? b.reason : null);
        case 'alert': return b.reason ? item(b.planId, REASONS[b.reason].text, b.reason) : item(b.planId, '你已看過提醒');
        case 'note': return item(b.planId, REASONS[b.reason].text, b.reason);
        default: return null;
    }
}
