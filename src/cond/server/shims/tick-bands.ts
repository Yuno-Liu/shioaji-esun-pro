// src/cond/server/shims/tick-bands.ts — fork：打包時取代 src/lib/tick-bands.ts（依賴 react 與瀏覽器 API 層）。
//
// 只影響期權級距；第一批只有股票。查不到時 utils/ticksize.ts 會改用合約的 tick。

import type { TickBand } from '../../../lib/types/contract';

export const bandTickFor = (_rule: string, _price: number): number | undefined => undefined;
export const prefetchTickBands = (_rule: string, _securityType: 'FUT' | 'OPT'): void => undefined;
export const bandsFor = (_rule: string): TickBand[] | undefined => undefined;
export const ensureTickBands = async (_rule: string, _securityType: 'FUT' | 'OPT'): Promise<TickBand[] | undefined> => undefined;
