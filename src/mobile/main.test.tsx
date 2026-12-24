// 手機入口的接線：根層錯誤邊界包住整個 App（沒有它，載入畫面不會移除、共用元件出錯會整頁空白）
import type { ReactElement } from 'react';
import { create, act } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ render: vi.fn() }));
vi.mock('../lib/polyfills', () => ({}));
vi.mock('../index.css', () => ({}));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: m.render }) }));
vi.mock('./app', () => ({ MobileApp: () => null }));
vi.mock('./start', () => ({ startMobile: vi.fn() }));
vi.mock('./lib/gesture-guard', () => ({ installGestureGuard: vi.fn() }));
vi.mock('./lib/privacy-cover', () => ({ installPrivacyCover: vi.fn() }));
vi.mock('./lib/secure-context', () => ({ isMobileSecure: () => true, readSecureContextDiagnostics: () => ({}) }));

afterEach(() => { vi.unstubAllGlobals(); });

it('RootErrorBoundary 包住 MobileApp，掛載後移除載入畫面', async () => {
    const loading = { remove: vi.fn() };
    const elements: Record<string, object> = { root: {}, 'boot-loading': loading };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('document', { getElementById: (id: string) => elements[id] ?? null, addEventListener: vi.fn() });
    await import('./main');
    expect(m.render).toHaveBeenCalledOnce();
    const { RootErrorBoundary } = await import('./components/root-error-boundary');
    const { MobileApp } = await import('./app');
    let view!: ReturnType<typeof create>;
    await act(async () => { view = create(m.render.mock.calls[0]![0] as ReactElement); });
    expect(view.root.findByType(RootErrorBoundary).findAllByType(MobileApp)).toHaveLength(1);
    expect(loading.remove).toHaveBeenCalled();
    await act(async () => view.unmount());
});
