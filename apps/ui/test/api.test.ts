import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemon, HttpError, workspaceApi } from '../src/api.ts';

class FakeEventSource {
  static current: FakeEventSource;
  listeners = new Map<string, () => void>();
  closed = false;

  constructor(_url: string) { FakeEventSource.current = this; }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener); }
  emit(name: string) { this.listeners.get(name)?.(); }
  close() { this.closed = true; }
}

afterEach(() => vi.unstubAllGlobals());

describe('daemon change stream authentication', () => {
  it('signs out when a restarted daemon rejects the old cookie', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 401 }));
    const statuses: string[] = [];
    const stop = daemon.subscribe(() => undefined, { onStatus: (status) => statuses.push(status) });
    FakeEventSource.current.emit('error');
    await vi.waitFor(() => expect(statuses).toContain('signed-out'));
    expect(FakeEventSource.current.closed).toBe(true);
    stop();
  });

  it('keeps retrying while the daemon is unreachable', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const statuses: string[] = [];
    const stop = daemon.subscribe(() => undefined, { onStatus: (status) => statuses.push(status) });
    FakeEventSource.current.emit('error');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(statuses).toEqual(['reconnecting']);
    expect(FakeEventSource.current.closed).toBe(false);
    stop();
  });
});

describe('stopping Drishya from Settings (#598, 0.2.1)', () => {
  const reply = (status: number, body: object) => ({ status, ok: status >= 200 && status < 300, statusText: '', text: async () => JSON.stringify(body) });

  it('sends one same-origin JSON POST with the confirmation, and takes the 202 as done', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(202, { stopping: true }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(workspaceApi.stopDrishya()).resolves.toEqual({ stopping: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/v1/instance/stop');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
  });

  it('reports a refusal instead of claiming it stopped', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(403, { error: 'only the full Drishya page can stop Drishya, not an agent app pane' })));
    const failure = await workspaceApi.stopDrishya().catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(403);
    expect((failure as Error).message).toContain('only the full Drishya page');
  });
});

describe('a busy daemon', () => {
  const busy = { status: 503, ok: false, text: async () => JSON.stringify({ busy: true, error: 'busy' }) };
  it('asks for a part of the history again, since asking only reads', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce({ status: 200, ok: true, text: async () => JSON.stringify({ start: 7 }) });
    vi.stubGlobal('fetch', fetch);
    expect(await daemon.history!('rec_1', { start: 7 })).toEqual({ start: 7 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('never repeats a request that changes something', async () => {
    const fetch = vi.fn().mockResolvedValue(busy);
    vi.stubGlobal('fetch', fetch);
    await expect(daemon.setBoundary!('rec_1', 3)).rejects.toThrow('busy');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
