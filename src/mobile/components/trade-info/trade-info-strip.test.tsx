// 商品頁資訊列的漲跌停標示：鎖住與否只看現在的五檔；訂閱中斷過的舊五檔不算
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ContractInfo } from '../../../lib/types/contract';

const m = vi.hoisted(() => ({ raw: undefined as unknown, paced: undefined as unknown }));
vi.mock('../../../hooks/use-stream', () => ({ useQuote: () => m.raw }));
vi.mock('../../hooks/use-paced-quote', () => ({ usePacedQuote: () => m.paced }));

import { TradeInfoStrip, type TradeInfoStripProps } from './trade-info-strip';

const contract = { code: '2330', security_type: 'STK', exchange: 'TSE', target_code: null, reference: 100, limit_up: 110, limit_down: 90, day_trade: 'Yes', update_date: '' } as ContractInfo;
const locked = { bid_price: ['110'], bid_volume: [500], ask_price: ['0'], ask_volume: [0] };
let view: ReactTestRenderer;
async function limitText() {
    const props = {
        code: '2330', contract, price: 110, priceIsTrade: true, quoteRef: 100, open: false, onOpen: () => undefined, punished: false,
        stats: { reference: 100, open: 100, high: 110, low: 100, totalVolume: 1, source: 'tick' },
    } as unknown as TradeInfoStripProps;
    await act(async () => { view = create(createElement(TradeInfoStrip, props)); });
    return view.root.findAll(n => n.props['data-testid'] === 'trade-info-limit' && typeof n.type === 'string')[0]!.children.join('');
}
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => { await act(async () => { view.unmount(); }); vi.unstubAllGlobals(); });

it('現在的五檔鎖住：標示鎖漲停；只有舊五檔：不說鎖住', async () => {
    m.raw = { bidask: locked };
    m.paced = { bidask: locked };
    expect(await limitText()).toContain('鎖');
    await act(async () => { view.unmount(); });
    m.paced = { oldBook: locked };
    const text = await limitText();
    expect(text).toContain('漲停');
    expect(text).not.toContain('鎖');
});
