import { expect, it } from 'vitest';
import { maskBrokerMessage, maskQuantitiesIn } from './mask-quantity';

it('句子裡的數量：只遮蔽張、股、口前的數字，價格照常', () => {
    expect(maskQuantitiesIn('已送出 賣出 1,200 張，跌到 950 元以下', true)).toBe('已送出 賣出 ••••• 張，跌到 950 元以下');
    expect(maskQuantitiesIn('成交 2口；另有 30 股', true)).toBe('成交 •••••口；另有 ••••• 股');
    expect(maskQuantitiesIn('成交 3 張', false)).toBe('成交 3 張');
});

it('券商訊息：連金額與寫在後面的數量一起遮蔽，錯誤代碼照常', () => {
    expect(maskBrokerMessage('[0231] 餘股數不足，股數：1000，尚缺 25,300 元', true)).toBe('[0231] 餘股數不足，股數：•••••，尚缺 ••••• 元');
    expect(maskBrokerMessage('股數：1000', false)).toBe('股數：1000');
});
