// src/lib/stream-startup.test.ts — first connection of a page: a failing
// first attempt retries after 250 ms (not the 1 s → 2 s backoff) a few
// times, then normal backoff; each step is recorded for startup timing (#142)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    marks: [] as [string, string | undefined][], child: false, autoOwn: true,
    forget: vi.fn(), publish: vi.fn(),
    claim: null as null | (() => void), release: null as null | (() => void),
}));
vi.mock('./shared-stream', () => ({
    createSharedStream: (options: { onOwn: () => void; onRelease: () => void }) => {
        let owner = false;
        m.claim = () => { owner = true; options.onOwn(); };
        m.release = () => { owner = false; options.onRelease(); };
        if (m.autoOwn) m.claim();
        return { isOwner: () => owner, publish: m.publish };
    },
}));
vi.mock('./runtime', () => ({ getApiBase: () => 'http://fixture.invalid', getStreamBase: () => 'http://fixture.invalid' }));
vi.mock('./api', () => ({ apiPost: vi.fn() }));
vi.mock('./server-info-store', () => ({ forgetServerInfo: m.forget, knownServerInfo: () => ({ simulation: true }) }));
vi.mock('./startup-timing', () => ({ markStage: (s: string, d?: string) => m.marks.push([s, d]) }));
vi.mock('./window-role', () => ({ isChildWindow: () => m.child }));

type Listener = (event: { data: string }) => void;
class FakeEventSource {
    static all: FakeEventSource[] = [];
    listeners = new Map<string, Listener[]>();
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(public url: string) { FakeEventSource.all.push(this); }
    addEventListener(name: string, l: Listener) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), l]); }
    close() { this.closed = true; }
    emit(name: string) { for (const l of this.listeners.get(name) ?? []) l({ data: '{}' }); }
}

beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    FakeEventSource.all = [];
    m.marks = [];
    m.forget.mockClear();
    m.child = false;
    m.autoOwn = true;
    m.claim = null;
    m.release = null;
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const last = () => FakeEventSource.all.at(-1)!;

// fork：第一次連上不重讀剛讀過的商品；斷線期間的變更一定補讀
describe('重新連線後的商品重讀通知', () => {
    const start = async () => {
        const stream = await import('./stream');
        const seen: string[] = [];
        stream.onContractEvent(e => seen.push(e.action));
        stream.ensureStream();
        return { stream, seen };
    };
    const wired = () => m.publish.mock.calls.filter(([wire]) => wire.name === 'contract_event').length;
    beforeEach(() => { m.publish.mockClear(); vi.spyOn(performance, 'now').mockReturnValue(1_000); });
    afterEach(() => { vi.restoreAllMocks(); });

    it('頁面剛開、第一次就連上：自己不重讀，其他視窗照樣收到；斷線再連上就重讀', async () => {
        const { seen } = await start();
        last().onopen!();
        expect(seen).toEqual([]);
        expect(wired()).toBe(1);
        last().onerror!();
        vi.advanceTimersByTime(250);
        last().onopen!();
        expect(seen).toEqual(['RECONNECT']);
        expect(wired()).toBe(2);
    });

    it('第一次連上之前失敗過，或開頁很久才連上：可能漏了變更，照樣重讀', async () => {
        const failed = await start();
        last().onerror!();
        vi.advanceTimersByTime(250);
        last().onopen!();
        expect(failed.seen).toEqual(['RECONNECT']);
        vi.resetModules();
        vi.mocked(performance.now).mockReturnValue(20_000);
        const late = await start();
        last().onopen!();
        expect(late.seen).toEqual(['RECONNECT']);
    });

    it('手機：等委託與持倉讀完才通知自己，其他視窗立即收到；等待中又斷線就留給下一次連上', async () => {
        const { stream, seen } = await start();
        const waits: Array<() => void> = [];
        stream.setReconnectRefreshWait(() => new Promise(resolve => { waits.push(resolve); }));
        const drop = () => { last().onerror!(); vi.advanceTimersByTime(1_000); last().onopen!(); };
        last().onopen!();
        drop();
        expect(wired()).toBe(2);
        expect(seen).toEqual([]);
        drop();
        waits[0]!();
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual([]); // 上一條連線的
        waits[1]!();
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['RECONNECT']);
    });
});

it('first attempts that fail retry after 250 ms, and opening is recorded', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    last().onerror!();
    vi.advanceTimersByTime(249);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2); // was 1000 ms
    last().onerror!();
    vi.advanceTimersByTime(250);
    expect(FakeEventSource.all).toHaveLength(3); // was a further 2000 ms
    expect(m.forget.mock.calls).toEqual(Array.from({ length: 3 }, () => ['http://fixture.invalid']));
    last().onopen!();
    last().emit('heartbeat');
    expect(stream.getStreamStatus()).toBe('live');
    const page = expect.stringMatching(/^page=\S+/);
    expect(m.marks.map(([s]) => s)).toEqual(['stream-connect', 'stream-error', 'stream-error', 'stream-open', 'stream-heartbeat']);
    expect(m.marks[0]![1]).toEqual(page);
    expect(m.marks[1]![1]).toMatch(/^page=\S+ failure=1 retry=250ms$/);
    expect(m.marks[2]![1]).toMatch(/^page=\S+ failure=2 retry=250ms$/);
    expect(m.marks[3]![1]).toMatch(/^page=\S+ failures=2 after=\d+ms$/);
});

it('after the fast retries the normal backoff applies unchanged', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    for (let i = 0; i < stream.STARTUP_FAST_RETRIES; i++) {
        last().onerror!();
        vi.advanceTimersByTime(stream.STARTUP_RETRY_MS);
    }
    const n = FakeEventSource.all.length;
    last().onerror!(); // 4th failure: 1 s backoff
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.all).toHaveLength(n);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(n + 1);
    last().onerror!(); // then 2 s
    vi.advanceTimersByTime(1999);
    expect(FakeEventSource.all).toHaveLength(n + 1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(n + 2);
});

it('a drop right after opening (page still starting) also retries fast', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    last().onopen!();
    last().onerror!();
    vi.advanceTimersByTime(250);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(m.marks.find(([s]) => s === 'stream-error')![1]).toMatch(/failure=1 after open retry=250ms$/);
    expect(stream.streamOpenedAt()).not.toBeNull();
});

it('once the page\'s stream has opened and startup is over, outages use the normal backoff', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    last().onopen!();
    vi.spyOn(performance, 'now').mockReturnValue(stream.STARTUP_WINDOW_MS + 1);
    last().onerror!();
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.all).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.all).toHaveLength(2);
    expect(m.marks.filter(([s]) => s === 'stream-error')).toEqual([]);
});

it('child windows record nothing', async () => {
    m.child = true;
    const stream = await import('./stream');
    stream.ensureStream();
    last().onerror!();
    vi.advanceTimersByTime(250);
    last().onopen!();
    expect(m.marks).toEqual([]);
});

it('a held stream connects only on release (or when the hold expires)', async () => {
    const stream = await import('./stream');
    stream.holdStream();
    stream.ensureStream(); // the dashboard mounts
    expect(FakeEventSource.all).toHaveLength(0);
    stream.releaseStream('server confirmed');
    expect(FakeEventSource.all).toHaveLength(1);
    expect(m.marks[0]![1]).toMatch(/server confirmed$/);
});

it('a hold nobody releases expires and connects anyway', async () => {
    const stream = await import('./stream');
    stream.holdStream();
    stream.ensureStream();
    vi.advanceTimersByTime(stream.STREAM_HOLD_MAX_MS);
    expect(FakeEventSource.all).toHaveLength(1);
});

it('a hold after the stream started is a no-op', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    stream.holdStream();
    stream.releaseStream();
    expect(FakeEventSource.all).toHaveLength(1);
});

it('an early stream waits for ownership and opens only after the owner claim', async () => {
    m.autoOwn = false;
    const stream = await import('./stream');
    stream.ensureStream();
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.all).toHaveLength(0);
    expect(m.marks).toEqual([]);
    m.claim!();
    expect(FakeEventSource.all).toHaveLength(1);
    expect(m.marks.map(([stage]) => stage)).toEqual(['stream-connect']);
});

it('releasing a startup hold while following never opens an EventSource', async () => {
    m.autoOwn = false;
    const stream = await import('./stream');
    stream.holdStream();
    stream.ensureStream();
    stream.releaseStream('server confirmed');
    expect(FakeEventSource.all).toHaveLength(0);
    m.claim!();
    expect(FakeEventSource.all).toHaveLength(1);
});

it('a queued fast retry is cancelled when ownership transfers', async () => {
    const stream = await import('./stream');
    stream.ensureStream();
    last().onerror!();
    m.release!();
    vi.advanceTimersByTime(stream.STARTUP_RETRY_MS);
    expect(FakeEventSource.all).toHaveLength(1);
    m.claim!();
    expect(FakeEventSource.all).toHaveLength(2);
});
