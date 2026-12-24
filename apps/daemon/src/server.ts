import type { EmbedCodes } from './embed-auth.ts';
import { consumeClaim } from './embed-private.ts';
import { instanceProof } from './instance-proof.ts';
import { PaneGrants, clearPaneCookie, paneCookie, paneTokensOf } from './pane-grants.ts';
import { isPaneHost, type PaneHost } from './embed-host.ts';
import { embedFailure, openEmbed, resolveEmbedRecording } from './embed-launch.ts';
import {queuedInputChunk} from './queued-inputs.ts';
import {recordedFileRoots,withFileRootDiskState} from './file-roots.ts';
import { folderRoute } from './folder-listing.ts';
import { HistoryLoading } from './history.ts';
import { OUT_OF_MEMORY } from './worker-limits.ts';
import {commandCursor} from '../../../packages/scene/src/commands.ts';
// Local HTTP API. Loopback only; per-launch token exchanged for an HttpOnly session cookie;
// strict Host and Origin checks; no generic filesystem access; passive capture plus explicitly opted-in native harness clients.
// Zero runtime dependencies on purpose: `node:http` + Server-Sent Events for change notices.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordingIdFor } from '@drishya/capture-core';
import { SourceWatch, defaultWatchRoots, type ChangeEvent, type HealthEvent, type WatchRoot } from '@drishya/ingest';
import { redactText } from '@drishya/privacy';
import { beginTask, errorFields, reportDiagnostic } from '@drishya/contracts';
import { isBusyError, retryBusy } from '@drishya/store';
import { logDir } from './diagnostics.ts';
import { openFolder, type FolderOpener } from './open-folder.ts';
import { consumeControlClaim } from './claim.ts';
import { instanceStatus } from './instance-status.ts';
import { App, HttpError, VERSION } from './app.ts';
import { storageUsageReader, sessionStorageUsageReader } from './storage.ts';
import { readPersistedOutput } from './persisted-output.ts';
import {readWebResult} from './web-results.ts';
import { readCheckpointFile } from './checkpoint-file.ts';
import { readImage, referencedImagePath } from './images.ts';
import { WorkspaceAccess } from './workspace.ts';
import { GitReview } from './git-review.ts';
import { GithubLinks, type GhRun } from './github-links.ts';
import { GitCompareService } from './git-compare-service.ts';
import { repositoryRoots } from './repository-root.ts';
import { sessionLinks } from './git-session-links.ts';
import { HarnessController } from './controller.ts';
import {sessionSegments} from './session-segments.ts';
import { readWorkingLocations, saveWorkingLocations } from './working-locations.ts';

export interface RecordingsTiming {
  probeId?: string;
  receivedAtMs: number;
  responseEndAtMs?: number;
  finishedAtMs: number;
  status: number;
}

/**
 * What a remembered pane (`drishya_pane`) may call: reading captured sessions and their history, the change stream and the
 * pending-focus read. An allow-list on purpose: a route added later is closed to it until someone decides otherwise. Nothing
 * here sends a prompt, answers an approval, interrupts, grants workspace reading, changes a setting, exports or imports,
 * lists the remembered panes, or reaches the working tree or Git (`workspace`, `git`, `graph`, `controller`, `export`).
 */
const PANE_GET_SUBS = new Set(['lineage', 'projection', 'web-result', 'queue', 'observations', 'artifacts', 'verification', 'delegation-thread', 'read-before',
  'finding-members', 'review-insights', 'commands', 'tools', 'tool-trail', 'screen', 'context-report', 'turns', 'reading-target', 'file-evidence', 'now', 'summary', 'file-operations', 'search', 'segments', 'bookmarks', 'file-roots', 'graph']);
export function paneMayCall(method: string, pathname: string): boolean {
  let parts: string[];
  try { parts = pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); } catch { return false; }
  const [a, id, sub] = parts;
  if (method === 'GET') {
    if (parts.length === 1) return a === 'config' || a === 'revisions' || a === 'changes' || a === 'recordings';
    if (a === 'embed') return id === 'focus' && parts.length === 2;
    if (a === 'recordings' && id && !id.includes('~')) {
      if (sub === undefined) return parts.length === 2;
      // The status of what the viewer shows beside the session (whether prompting or workspace reading is on): the status only.
      if (sub === 'controller' || sub === 'workspace') return parts.length === 3;
      return PANE_GET_SUBS.has(sub);
    }
    return false;
  }
  // POST that only reads or keeps this recording current: paging the history, catching up with its journal, following it live.
  // (`live` and `refresh` write only this program's own store, never the harness's files or the project.)
  return method === 'POST' && a === 'recordings' && !!id && !id.includes('~') && parts.length === 3 && (sub === 'history' || sub === 'refresh' || sub === 'live');
}
/** How long the session a launcher asked for waits for a pane to come and show it. */
const PENDING_FOCUS_MS = 120_000;

export interface ServerOptions {
  /** Set by `drishya serve` and the embed worker, never by a test server that does not ask: it enables `/v1/embed/session` and `/v1/embed/open`. */
  embedCodes?: EmbedCodes;
  /** In-process benchmark observer only; no endpoint, headers or persistence are added. */
  recordingsTiming?: (sample: RecordingsTiming) => void;
  port?: number;
  /** When `port` is taken, listen on a random free port instead of failing (the embed worker: it prefers the serve default). */
  portFallback?: boolean;
  host?: string;
  dataDir?: string;
  /** Extra origins allowed to call the API, e.g. the Vite dev server. */
  devOrigins?: string[];
  uiDir?: string;
  token?: string;
  app?: App;
  /** LINK-1: tests inject a fake `gh`; the default runs the person's installed GitHub CLI. */
  gh?: GhRun;
  /** #603: opens the log folder for Settings; tests pass a recorder. The default never launches inside a test process. */
  openFolder?: FolderOpener;
  /** #598: ends this instance, after `/v1/shutdown` has replied. Only the CLI's own servers pass it; without it there are no local
   *  control routes (`/v1/shutdown`, `/v1/control/*`). */
  onShutdownRequest?: () => void;
  /** Clock in ms, injectable for session-lifetime tests. */
  now?: () => number;
  /** A session unused for this long is signed out. Default 12 h. */
  sessionIdleMs?: number;
  /** A session older than this is signed out however active. Default 7 days. */
  sessionMaxAgeMs?: number;
  /** At most this many sessions; signing in beyond it drops the least recently used. Default 32. */
  maxSessions?: number;
  /** Synthetic/native transport substitution for integration tests; never exposed over HTTP. */
  controllerFactory?: (app: App, workspace: WorkspaceAccess) => HarnessController;
  /** Where session journals appear, for the Home notice (default: the built-in harnesses' folders). */
  watchRoots?: WatchRoot[];
}

/** The fields of a history page request (packages/scene HistoryQuery); anything else in the body is ignored. */
const HISTORY_FIELDS = ['start', 'count', 'step', 'promptStep', 'since', 'previousSince', 'selectedOperationId', 'observationId', 'anchorPassageId', 'tailFirst', 'pinnedPassageIds', 'filter', 'loadingOk'] as const;

/** SEC-4: the browser-opening link carries a code that works once, for two minutes; a few may be outstanding. */
const LAUNCH_CODE_MS = 2 * 60 * 1000;
const MAX_LAUNCH_CODES = 8;

/** At most this many open change streams (one per viewer tab). */
const MAX_STREAMS = 64;

/** A subscriber this far behind is disconnected; on reconnect it resyncs from revisions (B1b). */
const MAX_SSE_BUFFER = 1024 * 1024;

/**
 * Writes one SSE message, or disconnects a subscriber that has stopped reading, so a slow or
 * frozen tab can never make capture hold memory for it. Returns whether the client is kept.
 */
export function writeEvent(res: ServerResponse, data: string, maxBuffered = MAX_SSE_BUFFER): boolean {
  if (res.destroyed) return false;
  if (res.writableLength + Buffer.byteLength(data) > maxBuffered) {
    res.end();
    return false;
  }
  res.write(data);
  return true;
}

export interface RunningServer {
  url: string;
  token: string;
  /** The long-lived link, printed for the person's terminal. Never pass it to another program: it would sit in that program's command line. */
  launchUrl: string;
  /**
   * SEC-4: a link for opening the browser, which other local users can read in the process list (`xdg-open <url>`).
   * It carries a one-time code that signs in exactly once and expires in two minutes, never the token.
   */
  openUrl(): string;
  /** True when `portFallback` was set and the wanted port was taken, so this one listens elsewhere. */
  portFellBack: boolean;
  /** EMBED: open change streams and the last request time, so a detached embed worker can stop when nobody is looking. */
  activity(): { viewers: number; lastRequestAt: number; /** Open requests still importing: not idle. */ busy: number };
  app: App;
  server: Server;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

export const defaultUiDir = () => resolve(fileURLToPath(new URL('../../ui/dist', import.meta.url)));

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const host = opts.host ?? '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('Drishya binds to loopback only.');
  const app = opts.app ?? new App(opts.dataDir);
  const readStorageUsage = storageUsageReader(app.store.dataDir);
  const readSessionStorageUsage = sessionStorageUsageReader(app.store);
  const workspace = new WorkspaceAccess(app);
  const github = new GithubLinks(app, opts.gh);
  const gitReview = new GitReview(workspace, undefined, app.history, github);
  const gitCompare = new GitCompareService(app, gitReview, github);
  const repositoryRoot = repositoryRoots();
  const imports = new Map<string, { recordingId: string; total: number }>();
  let lastDiscovery: { at: number; sources: Awaited<ReturnType<typeof app.ingest.discover>> } | undefined;
  const controller = opts.controllerFactory?.(app, workspace) ?? new HarnessController(app, workspace);
  app.ingest.resetLiveFlags();
  app.ingest.setViewerPresent(false); // until a viewer connects to /v1/changes
  const token = opts.token ?? randomBytes(24).toString('hex');
  // The launch token is valid for this server's lifetime: it is the credential printed to the
  // person who started it, and scripts may use it as a bearer token. Browser sessions derived from
  // it expire when idle or old, are capped in number, and can be revoked (audit A10).
  const now = opts.now ?? (() => Date.now());
  const idleMs = opts.sessionIdleMs ?? 12 * 60 * 60 * 1000;
  const maxAgeMs = opts.sessionMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const maxSessions = opts.maxSessions ?? 32;
  // `pane`: signed in by an agent pane's one-use launch link, not by `drishya serve`'s link or token (#598: such a page cannot stop Drishya).
  const sessions = new Map<string, { created: number; lastSeen: number; host?: PaneHost; pane?: true }>();
  const launchCodes = new Map<string, number>();
  const issueLaunchCode = (): string => {
    const t = now();
    for (const [code, expires] of launchCodes) if (expires <= t) launchCodes.delete(code);
    while (launchCodes.size >= MAX_LAUNCH_CODES) launchCodes.delete(launchCodes.keys().next().value!);
    const code = randomBytes(24).toString('hex');
    launchCodes.set(code, t + LAUNCH_CODE_MS);
    return code;
  };
  /** A code signs in once: it is removed whether or not it was still fresh. */
  const consumeLaunchCode = (code: string): boolean => {
    const expires = launchCodes.get(code);
    launchCodes.delete(code);
    return expires !== undefined && expires > now();
  };
  const sessionExpired = (s: { created: number; lastSeen: number }, t: number) =>
    t - s.lastSeen > idleMs || t - s.created > maxAgeMs;
  const sessionValid = (sid: string, renew = false): boolean => {
    const s = sessions.get(sid);
    if (!s) return false;
    const t = now();
    if (sessionExpired(s, t)) {
      revokeSession(sid);
      return false;
    }
    if (renew) s.lastSeen = t;
    return true;
  };
  const uiDir = opts.uiDir ?? defaultUiDir();
  // A bearer stream uses the server lifetime. Cookie streams belong to the exact session
  // that authenticated the request, with the same expiry and revocation as ordinary reads.
  const panes = opts.embedCodes ? new PaneGrants(app.store.dataDir) : undefined;
  /** A session a launcher asked to show while no pane was connected: the next pane to look is taken to it, once. */
  const pendingFocus = new Map<string, { recordingId: string; expires: number }>();
  const clients = new Map<ServerResponse, { auth: string | true; beat: NodeJS.Timeout; embed: boolean; host?: PaneHost }>();
  /** A stream is live while whatever signed it in is: the server token, an unexpired session, or an unrevoked remembered pane (`pane:<id>`). */
  const authLive = (auth: string | true): boolean => auth === true || (auth.startsWith('pane:') ? !!panes?.has(auth.slice(5)) : sessionValid(auth));
  let port = opts.port ?? 7878;
  /** The app a pane belongs to: the host of the launcher whose link signed it in. A page cannot set it; none means unbound. */
  const hostOfAuth = (auth: string | true): PaneHost | undefined => (auth === true ? undefined : auth.startsWith('pane:') ? panes?.hostOf(auth.slice(5)) : sessions.get(auth)?.host);

  const removeClient = (res: ServerResponse) => {
    const client = clients.get(res);
    if (!client) return;
    clearInterval(client.beat);
    clients.delete(res);
    if (!clients.size) {
      sourceWatch.stop();
      // Nobody is looking: the tail relaxes its poll and releases the resident fold.
      app.ingest.setViewerPresent(false);
      app.ingest.releaseFolds();
    }
  };
  const revokeSession = (sid: string) => {
    sessions.delete(sid);
    for (const [res, client] of clients) {
      if (client.auth !== sid) continue;
      removeClient(res);
      res.end();
    }
  };
  const sendToClient = (res: ServerResponse, auth: string | true, data: string) => {
    if (!authLive(auth)) return;
    if (!writeEvent(res, data)) removeClient(res);
  };
  const broadcast = (data: string) => {
    for (const [res, client] of clients) sendToClient(res, client.auth, data);
  };
  const onChange = (ev: ChangeEvent) => {
    readStorageUsage.invalidate(); readSessionStorageUsage.invalidate();
    broadcast(`event: change\ndata: ${JSON.stringify(ev)}\n\n`);
    // The client keeps its selected physical control id. An ancestor append still invalidates its historical view.
    // #603: this runs inside the capture that emitted the notice, so its failure is logged, never thrown into capture.
    void retryBusy('lineage revision', () => app.store.noWait(() => {
      for (const recording of app.store.listRecordings()) {
        if (recording.id === ev.recordingId || !app.store.lineageView(recording.id)?.recordingIds.includes(ev.recordingId)) continue;
        app.store.db.prepare('UPDATE recordings SET revision=revision+1 WHERE id=?').run(recording.id);
        broadcast(`event: change\ndata: ${JSON.stringify({ ...ev, recordingId: recording.id, revision: app.store.getRecording(recording.id)?.revision })}\n\n`);
      }
    })).catch((error: unknown) => reportDiagnostic('task-failed', { task: 'change-notice', recordingId: ev.recordingId, ...errorFields(error) }));
  };
  // Capture state changes travel on their own event name, so viewers that only reload data on
  // `change` are not disturbed (B1, audit A05).
  const onHealth = (ev: HealthEvent) => broadcast(`event: health\ndata: ${JSON.stringify(ev)}\n\n`);
  app.ingest.on('change', onChange);
  app.ingest.on('health', onHealth);
  // LIVE-7: a harness starting a session tells connected viewers within about a second. It looks at file
  // names only, and runs only while a viewer is listening.
  const sourceWatch = new SourceWatch(opts.watchRoots ?? defaultWatchRoots(), () => broadcast('event: sources\ndata: {}\n\n'));

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(opts.devOrigins ?? [])]);

  const authed = (req: IncomingMessage): string | true | undefined => {
    const bearer = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer && safeEqual(bearer, token)) return true;
    // SEC-4: cookies have no port, so a page on another port of this host can add a second `drishya_session`
    // that browsers send ahead of the real one. Any valid one signs the request in; a bad one cannot lock the person out.
    return sessionsOf(req).find((sid) => sessionValid(sid, true));
  };

  // Both sign-in routes share one expiry, cap and cookie policy.
  const issueSession = (res: ServerResponse, host?: PaneHost, pane = false) => {
    const t = now();
    for (const [sid, session] of sessions) if (sessionExpired(session, t)) revokeSession(sid);
    while (sessions.size >= maxSessions) {
      const oldest = [...sessions].sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0]!;
      revokeSession(oldest[0]);
    }
    const sid = randomBytes(24).toString('hex');
    sessions.set(sid, { created: t, lastSeen: t, ...(host ? { host } : {}), ...(pane ? { pane: true as const } : {}) });
    res.setHeader('set-cookie', `drishya_session=${sid}; Max-Age=${Math.floor(maxAgeMs / 1000)}; HttpOnly; SameSite=Strict; Path=/`);
  };

  // #598: the local control routes, for `drishya ps` and `drishya stop`. A sign-in does not open them: they take only a
  // one-use claim from this data folder, which no page can create, and refuse any request a page sent (it has an Origin).
  const claimed = async (req: IncomingMessage) => {
    if (req.headers.origin) throw new HttpError(403, 'a local command sends no Origin');
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'JSON body required');
    const body = await readJson(req, 512);
    if (!(await consumeControlClaim(app.store.dataDir, port, body.claim))) throw new HttpError(401, 'invalid or expired claim');
    return body;
  };
  const shutdownRequest = async (req: IncomingMessage, res: ServerResponse, stop: () => void) => {
    await claimed(req);
    // The stop starts once the reply is out, so closing never waits on this request.
    res.once('close', () => setImmediate(stop));
    return json(res, { stopping: true, pid: process.pid, port }, 202);
  };
  const statusRequest = async (req: IncomingMessage, res: ServerResponse) => {
    await claimed(req);
    return json(res, await instanceStatus(app, port));
  };
  const unfollowRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const { recordingId } = await claimed(req);
    if (typeof recordingId !== 'string' || !app.ingest.isLive(recordingId)) throw new HttpError(404, 'that session is not being followed');
    await app.ingest.stopLive(recordingId); // the app's own stop-following: no journal or harness is touched
    return json(res, { live: app.ingest.isLive(recordingId) });
  };

  const inFlight = new Set<Promise<void>>();
  let lastRequestAt = Date.now();
  let openBusy = 0;
  let running: RunningServer | undefined;
  const url_ = () => `http://127.0.0.1:${port}`;
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.startsWith('/v1/control/')) lastRequestAt = Date.now();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      // DNS-rebinding and cross-site defences: the Host must be us, and so must any Origin.
      if (!allowedHosts().has(String(req.headers.host ?? ''))) throw new HttpError(421, 'unexpected host');
      const origin = req.headers.origin;
      if (origin && !allowedOrigins().has(origin)) throw new HttpError(403, 'unexpected origin');
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);

      if (!url.pathname.startsWith('/v1/')) return serveStatic(uiDir, url.pathname, res);
      if (url.pathname === '/v1/health') return json(res, { ok: true, version: VERSION });
      // A local command asks this server to prove it serves this data folder before it sends a claim (instance-proof.ts). The
      // answer is for this server's own port, so it is useless to whoever listens elsewhere. Only a server that takes claims answers.
      // Written as literal paths, which the security suite's route list reads.
      if ((url.pathname === '/v1/proof' || url.pathname === '/v1/control/proof') && req.method === 'GET') {
        res.setHeader('cache-control', 'no-store');
        if (origin) throw new HttpError(403, 'a local command has no Origin');
        const proof = opts.embedCodes || opts.onShutdownRequest ? await instanceProof(app.store.dataDir, port, url.searchParams.get('nonce')) : undefined;
        if (!proof) throw new HttpError(404, 'no proof for this request');
        return json(res, { proof });
      }
      if (url.pathname === '/v1/session' && req.method === 'POST') {
        const bearer = /^Bearer\s+(\S+)$/.exec(req.headers.authorization ?? '')?.[1];
        if (!bearer || !(safeEqual(bearer, token) || consumeLaunchCode(bearer))) throw new HttpError(401, 'invalid launch token');
        issueSession(res);
        return json(res, { ok: true });
      }
      // EMBED: a one-use code bound to one recording signs a harness pane in. The Host/Origin gate above has already run.
      if (url.pathname === '/v1/embed/session' && req.method === 'POST') {
        if (!opts.embedCodes) throw new HttpError(404, 'embed launch is not enabled');
        res.setHeader('cache-control', 'no-store');
        if (url.search || req.headers.authorization) throw new HttpError(400, 'JSON launch exchange required');
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'a JSON launch body is required');
        const body = await readJson(req, 2048) as Record<string, unknown> | null;
        const redeemed = body && !Array.isArray(body) && Object.keys(body).sort().join(',') === 'code,recordingId'
          && typeof body.code === 'string' && typeof body.recordingId === 'string' && app.store.getRecording(body.recordingId)
          ? opts.embedCodes.consume(body.code, body.recordingId) : undefined;
        if (!body || !redeemed) throw new HttpError(401, 'invalid or expired launch');
        issueSession(res, redeemed.host, true);
        // The pane is remembered, read-only, so a saved tab at this address signs in again after a restart. A failure to store it
        // must not fail the sign-in: the pane just has to be opened by a link again next time.
        try { if (panes) res.appendHeader('set-cookie', paneCookie(await panes.issue(redeemed.host))); } catch { /* not remembered */ }
        return json(res, { ok: true, recordingId: body.recordingId });
      }
      // EMBED: a launcher on this computer asks this running Drishya for a one-use pane link. It proves it may by quoting a
      // claim file only this user could create; a browser page has no such file, and any Origin is refused outright.
      if (url.pathname === '/v1/embed/open' && req.method === 'POST') {
        if (!opts.embedCodes) throw new HttpError(404, 'embed launch is not enabled');
        res.setHeader('cache-control', 'no-store');
        if (origin || url.search || req.headers.authorization || req.headers.cookie) throw new HttpError(400, 'a local launcher request has no Origin, query, credential or cookie');
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'a JSON launch body is required');
        const body = await readJson(req, 4096) as Record<string, unknown> | null;
        if (!body || Array.isArray(body) || typeof body.claim !== 'string' || !(await consumeClaim(app.store.dataDir, body.claim))) throw new HttpError(401, 'invalid or expired claim');
        const { claim: _claim, app: wantsApp, switch: wantsSwitch, host: wantsHost, ...selector } = body;
        // The launcher says which app it runs in (it holds the claim file only this user can make). Nothing else can set a pane's host.
        if (wantsHost !== undefined && !isPaneHost(wantsHost)) throw new HttpError(400, 'unknown pane host');
        const paneHost = isPaneHost(wantsHost) ? wantsHost : undefined;
        openBusy++;
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        // A first import of a large journal takes minutes: say so every few seconds, so the launcher knows it is not a hang.
        const beat = setInterval(() => { if (!res.destroyed) res.write('{"progress":true}\n'); }, 5000);
        try {
          let done: unknown;
          if (wantsApp === true) done = { url: running!.openUrl() };
          else if (wantsSwitch === true) {
            // Model-free switch: tell every open embed pane of the asking app (and only those) to show this session. The event names a
            // recording of this data folder and nothing else: no link, code or credential. No pane open: none is told, and none is made.
            // A pane of another app, or one opened without an app, is never told: a request without a host reaches only unbound panes.
            const recording = await resolveEmbedRecording(app, selector);
            const data = `event: embed-switch\ndata: ${JSON.stringify({ recordingId: recording.id })}\n\n`;
            let switched = 0;
            for (const [client, info] of clients) {
              if (!info.embed || info.host !== paneHost || !authLive(info.auth)) continue;
              if (writeEvent(client, data)) switched++; else removeClient(client);
            }
            // Nobody heard it: keep it for the next pane that looks (a saved tab coming back), for a short while.
            if (switched === 0) pendingFocus.set(paneHost ?? '', { recordingId: recording.id, expires: now() + PENDING_FOCUS_MS }); else pendingFocus.delete(paneHost ?? '');
            done = { switched, recordingId: recording.id, grants: panes?.count(paneHost) ?? 0 };
          } else done = await openEmbed(app, url_(), opts.embedCodes, selector, paneHost);
          if (!res.destroyed) res.write(JSON.stringify({ result: done }) + '\n');
        } catch (e) {
          if (!res.destroyed) res.write(JSON.stringify({ error: embedFailure(e) }) + '\n');
        } finally { clearInterval(beat); openBusy--; res.end(); }
        return;
      }
      let auth = authed(req);
      if (!auth && panes) {
        // A remembered pane signs in only the requests it may make. A bad or revoked cookie is the same as none.
        for (const token of paneTokensOf(req.headers.cookie)) {
          const grant = panes.check(token);
          if (!grant) continue;
          if (!paneMayCall(req.method ?? 'GET', url.pathname)) throw new HttpError(403, 'a remembered pane can only read captured sessions');
          if (grant.renewed) res.setHeader('set-cookie', paneCookie(token));
          auth = `pane:${grant.id}`;
          break;
        }
      }
      // Ahead of the sign-in requirement: a claim is the only thing that opens these.
      if (url.pathname === '/v1/shutdown' && req.method === 'POST' && opts.onShutdownRequest) return await shutdownRequest(req, res, opts.onShutdownRequest);
      if (url.pathname === '/v1/control/status' && req.method === 'POST' && opts.onShutdownRequest) return await statusRequest(req, res);
      if (url.pathname === '/v1/control/unfollow' && req.method === 'POST' && opts.onShutdownRequest) return await unfollowRequest(req, res);
      if (!auth) throw new HttpError(401, 'not signed in to this Drishya launch — open the link printed by `drishya serve`');
      // Sign-out. A cross-site form cannot send DELETE, and Origin is already checked above.
      if (url.pathname === '/v1/session' && req.method === 'DELETE') {
        for (const sid of sessionsOf(req)) revokeSession(sid);
        res.setHeader('set-cookie', 'drishya_session=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/');
        res.appendHeader('set-cookie', clearPaneCookie);
        return json(res, { ok: true });
      }
      // State-changing requests need an explicit JSON content type: a CSRF form cannot send one.
      if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'JSON body required');

      await route(req, res, url, auth);
    } catch (e) {
      const { status, body } = errorBody(e);
      if (status === 500) {
        console.error(redactText(e instanceof Error ? (e.stack ?? e.message) : String(e)).text);
        reportDiagnostic('task-failed', { task: routeLabel(req), ...errorFields(e) });
      }
      if (status === 503 && 'busy' in body) { reportDiagnostic('sqlite-busy', { operation: routeLabel(req), outcome: 'request-refused' }); res.setHeader('retry-after', '1'); }
      if (!res.headersSent) json(res, body, status);
      else res.end();
    }
  };
  const timings = opts.recordingsTiming ? new WeakMap<ServerResponse, Omit<RecordingsTiming, 'finishedAtMs' | 'status'>>() : undefined;
  const server = createServer((req, res) => {
    if (timings && req.method === 'GET' && req.url?.split('?')[0] === '/v1/recordings') {
      const raw = req.headers['x-drishya-bench-id'];
      const sample = { receivedAtMs: performance.now(), probeId: typeof raw === 'string' && /^\d{1,4}$/.test(raw) ? raw : undefined, responseEndAtMs: undefined as number | undefined };
      timings.set(res, sample);
      res.once('finish', () => {
        // An observer failure must never affect the request being measured.
        try { opts.recordingsTiming!({ ...sample, finishedAtMs: performance.now(), status: res.statusCode }); } catch {}
      });
    }
    // #603: the task label names this request in a stall report; a rejection that escapes the handler is logged, not fatal.
    const done = beginTask(routeLabel(req));
    const request = handleRequest(req, res).catch((error: unknown) => reportDiagnostic('task-failed', { task: routeLabel(req), ...errorFields(error) }));
    inFlight.add(request);
    void request.finally(() => { done(); inFlight.delete(request); });
  });

  /** #598 (0.2.1): may this sign-in stop Drishya from Settings? Only a server the CLI started can be stopped at all. A remembered
   *  pane (read-only) never may, and neither may a page signed in by an agent pane's launch link: a closed pane reopens with
   *  `/drishya`, and a pane should not end the Drishya a person is reading elsewhere. The launch token, or a session from
   *  `drishya serve`'s link, may. */
  const mayStop = (auth: string | true): boolean => {
    if (!opts.onShutdownRequest) return false;
    if (auth === true) return true;
    const session = auth.startsWith('pane:') ? undefined : sessions.get(auth);
    return !!session && !session.pane && !session.host;
  };
  const route = async (req: IncomingMessage, res: ServerResponse, url: URL, auth: string | true) => {
    const m = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // drop "v1"
    const [a, id, sub, subId] = parts;
    // EMBED: the session a launcher asked to show while no pane was connected, handed to the first pane that looks.
    if (a === 'embed' && id === 'focus' && !sub && m === 'GET') {
      // Only the pane of the same app (or an unbound one, for an unbound request) can take it.
      const key = hostOfAuth(auth) ?? '';
      const found = pendingFocus.get(key);
      const pending = found && found.expires > now() ? found : undefined;
      pendingFocus.delete(key);
      return json(res, { recordingId: pending?.recordingId ?? null });
    }
    // Remembered panes: listed and revoked from Settings. The cookie value is never stored, so it can never be listed.
    if (a === 'pane-grants' && !id && m === 'GET') return json(res, { items: panes?.list() ?? [] });
    if (a === 'pane-grants' && id && m === 'DELETE') {
      if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(400, 'Invalid remembered pane identity.');
      const removed = panes?.revoke(id) ?? false;
      for (const [res2, client] of clients) if (client.auth === `pane:${id}`) { removeClient(res2); res2.end(); }
      return json(res, { revoked: removed });
    }
    if(a==='checkout-grants'&&!id&&m==='GET')return json(res,{items:await workspace.remembered.list()});
    if(a==='checkout-grants'&&id&&m==='DELETE') {
      if(!/^[a-f0-9]{64}$/.test(id))throw new HttpError(400,'Invalid checkout grant identity.');
      workspace.revokeRemembered(id);return json(res,{revoked:true});
    }
    if (a === 'github' && id === 'status' && m === 'GET') return json(res, await github.status());
    if (a === 'github' && id === 'optin' && m === 'POST') { const body = await readJson(req, 1024) as { enabled?: unknown }; if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Send enabled: true or false.'); return json(res, await github.set(body.enabled)); }
    if (a === 'github' && id === 'item' && m === 'GET') return json(res, await github.item(url.searchParams.get('url') ?? ''));
    if (a === 'storage' && m === 'GET') {
      const details = url.searchParams.get('details');
      if (details !== null && details !== '1') throw new HttpError(400, 'invalid storage details');
      const usage = await readStorageUsage();
      return json(res, details ? { ...usage, ...await readSessionStorageUsage() } : usage);
    }
    if (a === 'working-locations' && m === 'GET') return json(res, readWorkingLocations(app));
    if (a === 'working-locations' && m === 'PUT') return json(res, saveWorkingLocations(app, await readJson(req,256*1024)));
    if (a === 'working-locations' && m === 'DELETE') {app.store.db.prepare("DELETE FROM meta WHERE key='ui-working-locations-v1'").run();return json(res,{cleared:true});}

    if (a === 'config' && m === 'GET') {
      return json(res, {
        version: VERSION,
        dataDir: app.store.dataDir,
        logDir: logDir(app.store.dataDir),
        adapters: Object.values(app.ingest.descriptors),
        stoppable: mayStop(auth),
      });
    }
    // #598 (0.2.1): Settings → About stops this Drishya. Only a full sign-in on a server the CLI started (see `mayStop`); the
    // reply goes out first and the server ends itself, exactly as for `drishya stop`. No PID is ended from here.
    if (a === 'instance' && id === 'stop' && !sub && m === 'POST') {
      if (!opts.onShutdownRequest) throw new HttpError(404, 'this Drishya cannot be stopped from the page; stop it where it was started');
      if (!mayStop(auth)) throw new HttpError(403, 'only the full Drishya page can stop Drishya, not an agent app pane');
      const body = await readJson(req, 256) as Record<string, unknown> | null;
      if (!body || Array.isArray(body) || body.confirm !== true) throw new HttpError(400, 'Send confirm: true to stop Drishya.');
      const stop = opts.onShutdownRequest;
      res.once('close', () => setImmediate(stop));
      return json(res, { stopping: true }, 202);
    }
    // #603: Settings → About shows the local diagnostics log. A fixed folder of this data folder; nothing from the request names it.
    if (a === 'diagnostics' && id === 'open-log-folder' && m === 'POST') return json(res, { opened: await (opts.openFolder ?? openFolder)(logDir(app.store.dataDir)) });
    if (a === 'changes' && m === 'GET') {
      // SEC-3: a viewer is one tab; a signed-in script could otherwise hold open streams without bound.
      if (clients.size >= MAX_STREAMS) throw new HttpError(429, 'too many open change streams');
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      // Every (re)connect starts with the current revisions, so a viewer that missed notices
      // converges even if nothing new is ever written (audit A07).
      res.write(`event: sync\ndata: ${JSON.stringify({ revisions: app.store.revisions() })}\n\n`);
      const beat = setInterval(() => sendToClient(res, auth, ': beat\n\n'), 25_000);
      // An embed pane says so (`?embed=1`): only those streams can be told to switch session (see /v1/embed/open `switch`).
      clients.set(res, { auth, beat, embed: url.searchParams.get('embed') === '1', ...(hostOfAuth(auth) ? { host: hostOfAuth(auth)! } : {}) });
      app.ingest.setViewerPresent(true);
      sourceWatch.start();
      res.once('close', () => removeClient(res));
      return;
    }
    if (a === 'revisions' && m === 'GET') return json(res, { revisions: app.store.revisions() });
    if (a === 'sources' && m === 'GET') {
      const report = await app.ingest.discoverReport();
      lastDiscovery = { at: Date.now(), sources: report.sources };
      return json(res, { ...report, sources: await Promise.all(report.sources.map(async s => ({ ...s, repositoryRoot: await repositoryRoot(s.cwd) }))) });
    }
    if (a === 'imports' && m === 'GET') return json(res, { imports: [...imports].map(([path, { recordingId, total }]) => ({ path, bytes: app.store.sourceBytes(recordingId), total })) });
    if(a==='search-library'&&m==='GET') {
      const q=url.searchParams.get('q')??'',root=url.searchParams.get('root')??undefined,harness=url.searchParams.get('harness')??undefined;
      const from=url.searchParams.get('from')??undefined,to=url.searchParams.get('to')??undefined;
      if(q.trim().length<2||q.length>200||/[\r\n]/.test(q)||(root&&root.length>2048)||(harness&&!['codex','claude-code','antigravity'].includes(harness)))throw new HttpError(400,'Invalid library search');
      for(const value of [from,to])if(value&&(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)||!Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value))throw new HttpError(400,'Invalid search date');
      if(from&&to&&from>to)throw new HttpError(400,'Search date range is reversed');
      const positive=(key:string,max:number)=>{const raw=url.searchParams.get(key);if(raw===null)return undefined;const value=Number(raw);if(!/^\d+$/.test(raw)||!Number.isSafeInteger(value)||value<1||value>max)throw new HttpError(400,`Invalid search ${key}`);return value;};
      return json(res,await app.history.searchLibrary({q,root,harness:harness as 'codex'|'claude-code'|'antigravity'|undefined,from,to,count:positive('count',50),before:positive('before',Number.MAX_SAFE_INTEGER)}));
    }
    if (a === 'import' && m === 'POST') {
      const body = await readJson(req);
      // Only sources that discovery found may be imported over the API: no arbitrary file reads.
      // The person just chose a row Home listed from a discovery of the last seconds, so reuse that list
      // instead of scanning every journal again before the import can start (LIVE-7: about 0.25 s).
      const wanted = (s: { path: string; adapterId: string }) => samePath(s.path, String(body.path ?? '')) && (!body.adapterId || s.adapterId === body.adapterId);
      let src = lastDiscovery && Date.now() - lastDiscovery.at < 15_000 ? lastDiscovery.sources.find(wanted) : undefined;
      if (!src) {
        const sources = await app.ingest.discover();
        lastDiscovery = { at: Date.now(), sources };
        src = sources.find(wanted);
      }
      if (!src) throw new HttpError(400, 'not a discovered harness session');
      imports.set(src.path, { recordingId: recordingIdFor(src.adapterId, src.path), total: src.bytes });
      const r = await app.ingest.importSource(src.adapterId, src.path, { title: src.title }).finally(() => imports.delete(src.path));
      if (body.live) app.ingest.startLive(r.recordingId);
      return json(res, { ...r, recording: app.store.getRecording(r.recordingId) });
    }
    if (a === 'recordings' && !id && m === 'GET') {
      const recordings = app.store.listRecordings();
      const repositories = await Promise.all(recordings.map(r => repositoryRoot(r.workspaceRoot)));
      const result = json(res, { recordings: recordings.map((r, index) => ({ ...r, repositoryRoot: repositories[index], sourceBytes: (app.store.lineageView(r.id)?.recordingIds ?? [r.id]).reduce((bytes, id) => bytes + app.store.sourceBytes(id), 0), live: app.ingest.isLive(r.id), privacyOutdated: app.ingest.privacyOutdated(r.id), health: app.ingest.health(r.id) })) });
      const sample = timings?.get(res);
      if (sample) sample.responseEndAtMs = performance.now();
      return result;
    }

    if (a === 'recordings' && id) {
      // SEC-4: a combined view is `a+b`; an empty part (`+`, `a+`) names no recording and used to reach code that assumed one.
      if (id.split('+').some((part) => !part)) throw new HttpError(404, 'no such recording');
      // Checkout keys are read contexts only. In particular they never reach controller,
      // journal import/delete/export, or mutation of the captured session's metadata.
      if (id.includes('~')) {
        app.checkoutOwner(id);
        if (!['workspace', 'git', 'graph', 'compare-evidence'].includes(sub ?? '') || sub === 'workspace' && ['setup', 'image', 'image-grant'].includes(subId ?? '')) throw new HttpError(400, 'A checkout view supports Files, Git and the map only.');
      }
      if (sub === 'checkout' && m === 'POST') {
        const body=await readJson(req,256);
        if(Object.keys(body).some(key=>key!=='prefix') || body.prefix!==undefined && typeof body.prefix!=='string')throw new HttpError(400,'Choose a recorded checkout.');
        return json(res,await app.chooseCheckout(id,body.prefix));
      }
      const firstId = id.split('+')[0]!;
      if(sub==='segments'&&m==='GET') {
        const recording=app.recording(firstId);
        if(id.includes('+')||recording.harness!=='codex'||!recording.sourcePath) return json(res,{items:[],partial:false});
        return json(res,await sessionSegments(recording.sourcePath,await app.ingest.discover('codex')));
      }
      if (sub === 'refresh' && m === 'POST') {
        if(id.includes('+')) throw new HttpError(400,'Refresh one local session at a time.');
        const recording=app.recording(id);
        if(!recording.sourcePath) return json(res,{added:0,more:false});
        return json(res,await app.ingest.sync(id,{turnBytes:16*1024*1024,acceptUnterminated:false}));
      }
      // #603: Retry for one session whose import, follow or read failed; the others are not involved.
      if (sub === 'retry' && m === 'POST') {
        if(id.includes('+')) throw new HttpError(400,'Retry one local session at a time.');
        if(!app.recording(id).sourcePath) return json(res,{added:0,gaps:0,more:false});
        return json(res,{...await app.ingest.retry(id),health:app.ingest.health(id)});
      }
      if (sub === 'rescan' && (m === 'GET' || m === 'POST')) {
        if (id.includes('+')) throw new HttpError(400, 'Rescan one local recording at a time.');
        const recording = app.recording(id);
        let available = false;
        try { available = !!recording.sourcePath && statSync(recording.sourcePath).isFile(); } catch { /* Retained evidence can outlive its journal. */ }
        if (m === 'GET') return json(res, { available });
        if (!available) throw new HttpError(404, 'The original journal is unavailable. Captured history remains readable.');
        return json(res, await app.ingest.rescan(id));
      }
      if (sub === 'workspace' && !subId && m === 'GET') return json(res, await workspace.restoreStatus(id));
      if(sub==='workspace'&&subId==='setup'&&m==='GET') {
        if(id.includes('+'))throw new HttpError(400,'Choose one session workspace.');
        const [setup,native]=await Promise.all([workspace.setup(id),controller.readiness(id)]);
        return json(res,{...setup,native});
      }
      if(sub==='workspace'&&subId==='revoke'&&m==='POST'){workspace.revoke(id);return json(res,workspace.status(id));}
      if (sub === 'git' && !subId && m === 'GET') return json(res, gitReview.status(id));
      if (sub === 'git' && subId === 'approve' && m === 'POST') return json(res, await gitReview.approve(id));
      if (sub === 'git' && subId === 'snapshot' && m === 'GET') return json(res, await gitReview.snapshot(id, intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER)));
      if(sub==='git'&&subId==='generation'&&m==='GET')return json(res,await gitReview.generation(id));
      if(sub==='git'&&subId==='history'&&m==='GET'){const page=await gitReview.history(id,{start:intParam(url,'start',0,0,10_000_000),referenceStart:intParam(url,'referenceStart',0,0,10_000_000),reference:url.searchParams.get('reference')??'all',query:url.searchParams.get('q')??'',generation:url.searchParams.get('generation')??undefined});return json(res,{...page,sessionLinks:{...sessionLinks(app.store,id,page.commits.map(commit=>commit.hash)),...page.sessionLinks}});}
      if(sub==='git'&&subId==='compare-refs'&&m==='GET')return json(res,await gitCompare.refs(id));
      if(sub==='git'&&subId==='compare'&&m==='GET')return json(res,await gitCompare.compare(id,{base:url.searchParams.get('base')??'',head:url.searchParams.get('head')??''}));
      if(sub==='git'&&subId==='compare-file'&&m==='GET')return json(res,await gitCompare.file(id,{base:url.searchParams.get('base')??'',head:url.searchParams.get('head')??'',path:url.searchParams.get('path')??'',side:url.searchParams.get('side')==='base'?'base':'head'}));
      if(sub==='git'&&subId==='compare-pulls'&&m==='GET')return json(res,await gitCompare.pulls(id));
      if(sub==='git'&&subId==='compare-remote'&&m==='GET')return json(res,await gitCompare.remote(id,intParam(url,'pr',0,1,999_999_999)));
      if(sub==='compare-evidence'&&m==='GET'){
        for(const key of id.split('+'))app.recording(key);
        const paths=url.searchParams.getAll('path');
        if(!paths.length||paths.length>200||paths.some(path=>!path||path.length>1024))throw new HttpError(400,'Choose 1 to 200 file paths');
        return json(res,await gitCompare.evidence(id,paths));
      }
      if(sub==='git'&&subId==='ref'&&m==='GET')return json(res,await gitReview.ref(id,url.searchParams.get('rev')??''));
      if(sub==='git'&&subId==='commit'&&m==='GET')return json(res,await gitReview.commit(id,url.searchParams.get('hash')??'',intParam(url,'parent',0,0,1023),intParam(url,'start',0,0,10_000_000),url.searchParams.get('generation')??undefined));
      if (sub === 'workspace' && subId === 'approve' && m === 'POST') {
        const body=await readJson(req);
        if(body.remember!==undefined&&typeof body.remember!=='boolean')throw new HttpError(400,'Remember must be a boolean.');
        return json(res, await workspace.approve(id, body.remember === true, body.expectedIdentity));
      }
      // FILES (#602): the Files tree lists the approved folder; folder-listing.ts holds the rules.
      if (sub === 'workspace' && subId === 'folder' && m === 'GET') return json(res, await folderRoute(workspace, id, 'folder', m, url, async () => ({})));
      if (sub === 'workspace' && subId === 'find' && m === 'GET') return json(res, await folderRoute(workspace, id, 'find', m, url, async () => ({})));
      if (sub === 'workspace' && subId === 'present' && m === 'POST') return json(res, await folderRoute(workspace, id, 'present', m, url, () => readJson(req, 2 * 1024 * 1024)));
      if (sub === 'workspace' && subId === 'file' && m === 'GET') return json(res, await workspace.read(id, url.searchParams.get('path') ?? '', intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER), intParam(url, 'count', 200, 1, 200)));
      if (sub === 'workspace' && subId === 'document' && m === 'GET') return json(res, await workspace.read(id, url.searchParams.get('path') ?? '', 0, Number.MAX_SAFE_INTEGER));
      if (sub === 'controller' && !subId && m === 'GET') return json(res, controller.status(id));
      if (sub === 'controller' && subId === 'settings' && m === 'POST') return json(res, await controller.inspect(id));
      if (sub === 'controller' && subId === 'prompt' && m === 'POST') {
        const body = await readJson(req, 9 * 1024 * 1024);
        return json(res, await controller.start(id, body.prompt, body.exclusive, body.attachments, body.options));
      }
      if(sub==='controller'&&subId==='answer'&&m==='POST') {const body=await readJson(req,32000);return json(res,controller.answer(id,body.runId,body.requestId,body.answers));}
      if (sub === 'controller' && subId === 'approval' && m === 'POST') {
        const body = await readJson(req);
        return json(res, controller.decide(id, body.runId, body.approvalId, body.allow));
      }
      if (sub === 'controller' && subId === 'stop' && m === 'POST') return json(res, await controller.stop(id, (await readJson(req)).runId));
      if (!sub && m === 'GET') return json(res, { recording: { ...app.recording(firstId), live: app.ingest.isLive(firstId), privacyOutdated: app.ingest.privacyOutdated(firstId), health: app.ingest.health(firstId) } });
      if (!sub && m === 'DELETE') {
        app.recording(firstId);
        await controller.forget(firstId); workspace.revokeRecording(firstId); gitReview.revoke(firstId);
        const removed = await app.forget(firstId);
        readStorageUsage.invalidate(); readSessionStorageUsage.invalidate();
        lastDiscovery = undefined;
        broadcast('event: sources\ndata: {}\n\n');
        return json(res, { ok: true, ...removed });
      }
      if (sub === 'history' && m === 'POST') {
        for (const key of id.split('+')) app.recording(key);
        const body = await readJson(req);
        for (const field of ['start', 'count', 'step', 'promptStep', 'since', 'previousSince']) if (body[field] !== undefined && (!Number.isSafeInteger(body[field]) || Number(body[field]) < 0)) throw new HttpError(400, `invalid ${field}`);
        for (const field of ['selectedOperationId', 'observationId', 'anchorPassageId']) if (body[field] !== undefined && (typeof body[field] !== 'string' || String(body[field]).length > 512)) throw new HttpError(400, `invalid ${field}`);
        if (body.tailFirst !== undefined && typeof body.tailFirst !== 'boolean') throw new HttpError(400, 'invalid tailFirst');
        if (body.pinnedPassageIds !== undefined && (!Array.isArray(body.pinnedPassageIds) || body.pinnedPassageIds.length > 3 || body.pinnedPassageIds.some((pin: unknown) => typeof pin !== 'string' || pin.length > 512))) throw new HttpError(400, 'invalid passage pins');
        if (body.filter !== undefined && (!body.filter || typeof body.filter !== 'object' || Array.isArray(body.filter))) throw new HttpError(400, 'invalid filter');
        if (body.filter) for (const [key, value] of Object.entries(body.filter)) if (!['agentId', 'kind', 'tool', 'server'].includes(key) || typeof value !== 'string' || value.length > 512) throw new HttpError(400, 'invalid filter');
        if (body.loadingOk !== undefined && typeof body.loadingOk !== 'boolean') throw new HttpError(400, 'invalid loadingOk');
        // SEC-4: only the validated fields go to the worker. The whole body used to be cloned into it, and a body nested a few
        // thousand levels deep overflowed the stack inside postMessage (500).
        const query = Object.fromEntries(HISTORY_FIELDS.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]));
        return historyJson(res, await app.history.pageBytes(app.readingId(id), query));
      }
      if(sub==='finding-members'&&m==='GET') {
        for(const part of id.split('+'))app.recording(part);
        const key=url.searchParams.get('key')??'',raw=url.searchParams.get('page')??'0',page=Number(raw),q=url.searchParams.get('q')??'';
        if(!/^(unknown|missing-change|gaps|repeat\/.+)$/.test(key)||key.length>600||q.length>200||!/^\d+$/.test(raw)||!Number.isSafeInteger(page)||page>1_000_000)throw new HttpError(400,'Invalid finding query');
        return json(res,await app.history.findingMembers(app.readingId(id),key,page,q));
      }
      if(sub==='review-insights'&&m==='GET') {
        for(const key of id.split('+'))app.recording(key);
        const raw=url.searchParams.get('page')??'0',page=Number(raw);
        if(!/^\d+$/.test(raw)||!Number.isSafeInteger(page)||page>1_000_000)throw new HttpError(400,'Invalid review page');
        const kind=url.searchParams.get('kind')??undefined;
        if(kind&&!['repeated-command','unknown-outcome','missing-change','capture-gap'].includes(kind))throw new HttpError(400,'Invalid finding category');
        return json(res,await app.history.reviewInsights(app.readingId(id),page,kind as 'repeated-command'|'unknown-outcome'|'missing-change'|'capture-gap'|undefined));
      }
      if(sub==='commands'&&m==='GET') {
        for(const key of id.split('+'))app.recording(key);
        const q=url.searchParams.get('q')??'',status=url.searchParams.get('status')??undefined,cursor=url.searchParams.get('cursor')??undefined,direction=url.searchParams.get('direction')??'older';
        if(q.length>200||status&&!['ok','error','running','unknown'].includes(status)||!['older','newer'].includes(direction))throw new HttpError(400,'Invalid command filter');
        if(cursor)try{commandCursor(cursor);}catch{throw new HttpError(400,'Invalid command cursor');}
        return json(res,await app.history.commands(app.readingId(id),{q,status:status as 'ok'|'error'|'running'|'unknown'|undefined,cursor,direction:direction as 'older'|'newer'}));
      }
      if(sub==='tools'&&m==='GET') {
        for(const key of id.split('+'))app.recording(key);
        return json(res,await app.history.tools(app.readingId(id),url.searchParams.has('step')?intParam(url,'step',0,0,Number.MAX_SAFE_INTEGER):undefined));
      }
      if(sub==='tool-trail'&&m==='GET') {
        for(const key of id.split('+'))app.recording(key);
        const field=(name:string)=>{const value=url.searchParams.get(name);if(value!==null&&(!value||value.length>300))throw new HttpError(400,'Invalid tool filter');return value??undefined;};
        const filter={tool:field('tool'),server:field('server'),kind:field('kind'),agent:field('agent')};
        if(!filter.tool&&!filter.server&&!filter.kind)throw new HttpError(400,'Name a tool, a server or a kind');
        const from={id:field('from'),at:url.searchParams.has('at')?intParam(url,'at',0,0,Number.MAX_SAFE_INTEGER):undefined};
        return json(res,await app.history.toolTrail(app.readingId(id),filter,from,url.searchParams.has('step')?intParam(url,'step',0,0,Number.MAX_SAFE_INTEGER):undefined));
      }
      if(sub==='screen'&&m==='GET') {
        for(const key of id.split('+'))app.recording(key);
        return json(res,await app.history.screen(app.readingId(id),url.searchParams.has('step')?intParam(url,'step',0,0,Number.MAX_SAFE_INTEGER):undefined));
      }
      if (sub === 'context-report' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        return json(res, { candidates: await app.history.contextReport(app.readingId(id)) });
      }
      if (sub === 'turns' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        return json(res, { turns: await app.history.turns(app.readingId(id)) });
      }
      if (sub === 'reading-target' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        const kind = url.searchParams.get('kind') ?? 'operation', direction = url.searchParams.get('direction') ?? '1', edge = url.searchParams.get('edge') ?? undefined;
        const fields = Object.fromEntries(['from', 'turnFrom', 'agent', 'tool', 'server', 'operationKind'].flatMap(key => url.searchParams.has(key) ? [[key, url.searchParams.get(key)!]] : []));
        if (!['operation','edit','failure','turn'].includes(kind) || !['1','-1'].includes(direction) || edge && !['first','last'].includes(edge) || Object.values(fields).some(value => !value || value.length > 300)) throw new HttpError(400, 'Invalid reading cursor');
        return json(res, await app.history.readingTarget(app.readingId(id), { kind: kind as 'operation'|'edit'|'failure'|'turn', direction: direction === '-1' ? -1 : 1, edge: edge as 'first'|'last'|undefined, ...fields, at: url.searchParams.has('at') ? intParam(url, 'at', 0, 0, Number.MAX_SAFE_INTEGER) : undefined }));
      }
      if (sub === 'file-evidence' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        const paths = url.searchParams.getAll('path');
        if (!paths.length || paths.length > 100 || paths.some(path => !path || path.length > 1024)) throw new HttpError(400, 'Choose 1 to 100 file paths');
        return json(res, await app.history.fileEvidence(app.readingId(id), paths, url.searchParams.has('step') ? intParam(url, 'step', 0, 0, Number.MAX_SAFE_INTEGER) : undefined));
      }
      if (sub === 'now' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        return json(res, await app.history.now(app.readingId(id)));
      }
      if (sub === 'summary' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        return json(res, await app.history.summary(app.readingId(id), intParam(url, 'from', 0, 0, Number.MAX_SAFE_INTEGER)));
      }
      if (sub === 'history-marker' && m === 'POST') {
        for (const key of id.split('+')) app.recording(key);
        const body = await readJson(req);
        const types = Array.isArray(body.types) ? body.types.filter((type: unknown) => ['turn', 'edit', 'fail', 'pass', 'prose', 'gap', 'spawn'].includes(String(type))) : [];
        return json(res, { step: await app.history.marker(app.readingId(id), Number(body.step) || 0, types, body.direction === -1 ? -1 : 1) });
      }
      if (sub === 'file-operations' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key);
        return json(res, await app.history.file(app.readingId(id), url.searchParams.get('path') ?? '', intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER), intParam(url, 'count', 100, 1, 200), url.searchParams.has('step') ? intParam(url, 'step', 0, 0, Number.MAX_SAFE_INTEGER) : undefined, (url.searchParams.get('q') ?? '').slice(0, 1000), (url.searchParams.get('selected') ?? '').slice(0, 1000) || undefined));
      }
      if (sub === 'file-roots' && m === 'GET') {
        const ids=app.readingId(id).split('+'); for(const key of ids) app.recording(key);
        const metadata=await recordedFileRoots(app.store,ids);
        const roots=await app.history.fileRoots(app.readingId(id),metadata.roots,app.recording(id.includes('+')?ids[0]!:id).workspaceRoot);
        return json(res,await withFileRootDiskState({...metadata,roots}));
      }
      if (sub === 'lineage' && m === 'GET') { app.recording(id); return json(res, { lineage: app.store.lineageView(id) ?? null }); }
      if (sub === 'projection' && m === 'GET') return json(res, app.projection(id));
      if(sub==='web-result'&&subId&&m==='GET'){
        const key=app.readingId(id).split('+').find(key=>subId.startsWith(`${key}.`));
        if(!key)throw new HttpError(400,'Choose a recorded web operation.');
        app.recording(key);
        const start=intParam(url,'start',0,0,Number.MAX_SAFE_INTEGER),count=intParam(url,'count',100,1,200);
        const q=url.searchParams.get('q')??'',resultId=url.searchParams.get('result')??undefined;
        if(q.length>500||(resultId&&resultId.length>1000))throw new HttpError(400,'Invalid recorded-result query.');
        try{return json(res,readWebResult(app.store,key,subId,{start,count,q,resultId}));}
        catch{throw new HttpError(404,'No matching captured web result.');}
      }
      if (sub === 'queue' && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'Choose a physical queue owner.');
        app.recording(id);
        const through = url.searchParams.get('through') ?? undefined;
        if (through && through.length > 1000 || subId && subId.length > 1000) throw new HttpError(400, 'Invalid queue reading.');
        try {
          if (subId) {
            const visible = await app.history.queue(app.readingId(id), id, {through, receiptId: subId, count: 1});
            if (!visible.items.some(item => item.id === subId)) throw new HttpError(404, 'Queued input was not captured at this point.');
            const chunk = queuedInputChunk(app.store, id, subId, undefined, intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER));
            if (!chunk) throw new HttpError(404, 'Queued input was not captured at this point.');
            return json(res, chunk);
          }
          const state=url.searchParams.get('state') ?? undefined;
          if (state !== undefined && state !== 'pending' && state !== 'history') throw new HttpError(400,'Invalid queue state.');
          return json(res, await app.history.queue(app.readingId(id), id, {through, ...(url.searchParams.has('step') ? {step:intParam(url,'step',0,0,Number.MAX_SAFE_INTEGER)} : {}), ...(state ? {state} : {}), before: intParam(url, 'before', Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER), count: intParam(url, 'count', 20, 1, 50)}));
        } catch (error) {
          if (error instanceof HttpError || error instanceof HistoryLoading) throw error;
          throw new HttpError(400, 'Invalid queue reading boundary or range.');
        }
      }
      if (sub === 'observations' && m === 'GET') {
        app.recording(firstId);
        const after = intParam(url, 'after', -1, -1, Number.MAX_SAFE_INTEGER);
        const limit = intParam(url, 'limit', 200, 1, 1000);
        return json(res, { observations: app.store.observations(firstId, after, limit) });
      }
      if (sub === 'artifacts' && subId && m === 'GET') {
        if (url.searchParams.has('byteStart')) {
          for (const key of id.split('+')) app.recording(key);
          const start = intParam(url, 'byteStart', 0, 0, Number.MAX_SAFE_INTEGER);
          const field = url.searchParams.get('field') ?? undefined;
          if (field !== undefined && field !== 'text' && field !== 'structured') throw new HttpError(400, 'Invalid captured result field.');
          try { return json(res, await app.history.artifactChunk(app.readingId(id), subId, start, field)); }
          catch (error) { if (error instanceof HistoryLoading) throw error; if (error instanceof Error && error.message.includes('UTF-8')) throw new HttpError(400, 'Invalid UTF-8 portion boundary.'); throw new HttpError(404, 'Stored result not found.'); }
        }
        if (url.searchParams.has('find')) {
          for (const key of id.split('+')) app.recording(key);
          const query = url.searchParams.get('find') ?? '', continuation = url.searchParams.get('cursor') ?? undefined;
          if (!query || query.length > 200 || /[\r\n]/.test(query) || (continuation && !/^[a-f0-9-]{36}$/.test(continuation))) throw new HttpError(400, 'Invalid stored search.');
          let result;
          try { result = await app.history.artifactFind(app.readingId(id), subId, query, intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER), continuation); }
          catch (error) { if (error instanceof HistoryLoading || error instanceof HttpError) throw error; throw new HttpError(404, 'Stored result not found.'); } // SEC-4: an unknown artifact is a 404, not a 500
          return json(res, result ?? { matches: [], totalLines: 0, scannedThrough: 0, skippedLines: 0, available: false });
        }
        const start = intParam(url, 'start', 0, 0, Number.MAX_SAFE_INTEGER);
        const count = intParam(url, 'count', 20_000, 0, 20_000);
        if (app.paged(id)) return json(res, await app.history.artifact(app.readingId(id), subId, start, count));
        const projection=app.projection(id);
        // Bounded worker views retain long inputs as derived artifacts even when
        // this small session's ordinary projection keeps that input inline.
        if(subId.endsWith('_input')&&projection.operations.some(op=>subId===`art_${op.id}_input`))return json(res,await app.history.artifact(app.readingId(id),subId,start,count));
        return json(res, app.artifactSlice(projection, subId, start, count));
      }
      if (sub === 'graph' && !subId && m === 'GET') return json(res, await app.graph(id, url.searchParams.get('refresh') === '1'));
      // Scanning a folder for the map is an explicit approval of the captured root only (B2).
      if (sub === 'graph' && subId === 'approve' && m === 'POST') return json(res, await app.approveGraphRoot(firstId, (await readJson(req)).root as string | undefined));
      if (sub === 'search' && m === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const ids = app.readingId(id).split('+');
        const lineage = app.store.lineageForIds(ids);
        return json(res, { hits: lineage ? app.store.lineageSearch(lineage, q) : ids.flatMap(r => app.store.search(r, q, 50)) });
      }
      if (sub === 'live' && m === 'POST') {
        const body = await readJson(req);
        app.recording(firstId);
        if (body.on) {
          app.ingest.startLive(firstId);
          // The page reloads as soon as this returns; wait (briefly) for the first read so it sees what the agent wrote meanwhile, not the state at the last import.
          await Promise.race([app.ingest.liveTurn(firstId), new Promise<void>((ok) => setTimeout(ok, 1500).unref())]);
        } else await app.ingest.stopLive(firstId);
        return json(res, { live: app.ingest.isLive(firstId) });
      }
      if (sub === 'sync' && m === 'POST') { app.recording(firstId); return json(res, await app.ingest.sync(firstId)); } // SEC-4: an unknown id is a 404, not a 500
      if (sub === 'export' && m === 'GET') {
        for (const key of id.split('+')) app.recording(key); // SEC-4: an unknown or empty part is a 404, not a 500
        const bundle = await app.exportBundle(id);
        res.setHeader('content-disposition', `attachment; filename="drishya-${firstId}.json"`);
        return json(res, bundle);
      }
      // The reader's "seen through here" mark for one recording (P2-A). It moves only on this
      // explicit request; opening or scrolling a recording never advances it.
      // P2-C: test runs recorded after one change, computed on the whole session in the worker.
      // Order only, never coverage; see packages/scene/src/verification.ts.
      if (sub === 'verification' && subId && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'verification is computed per recording, not for a combined view');
        app.recording(firstId);
        const trail = await app.history.verification(app.readingId(id), subId);
        if (!trail) throw new HttpError(404, 'not a captured change in this recording');
        return json(res, trail);
      }
      if(sub==='delegation-thread'&&subId&&m==='GET'){
        if(id.includes('+'))throw new HttpError(400,'Choose one recording for a delegation thread.');
        app.recording(id);
        const value=await app.history.delegationThread(app.readingId(id),subId,intParam(url,'start',0,0,10_000_000),url.searchParams.has('step')?intParam(url,'step',0,0,10_000_000):undefined,intParam(url,'taskStart',0,0,10_000_000));
        if(!value)throw new HttpError(404,'No captured delegation at this position.');
        return json(res,value);
      }
      // READ-6: which lines of a file the agent had read, as recorded, before one edit.
      if (sub === 'read-before' && subId && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'read-before-write is computed per recording, not for a combined view');
        app.recording(firstId);
        const found = await app.history.readBefore(app.readingId(id), subId);
        if (!found) throw new HttpError(404, 'no read-before-write facts for this operation');
        return json(res, found);
      }
      // DATA-4: full output Claude Code saved to a file, read only on request and redacted.
      if (sub === 'persisted-output' && subId && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'saved output is read per recording, not for a combined view');
        app.recording(firstId);
        return json(res, await readPersistedOutput(app.store, firstId, subId));
      }
      // CONTENT-1: the current file behind an image path one of this recording's actions referenced.
      // Needs workspace approval; it is today's file, so it is never cached.
      if(sub==='workspace'&&subId==='image-grant'&&m==='POST') {
        if(id.includes('+'))throw new HttpError(400,'choose one session workspace');
        const body=await readJson(req,2048);
        if(typeof body.operation!=='string'||Object.keys(body).some(key=>key!=='operation'))throw new HttpError(400,'choose one recorded image operation');
        const path=referencedImagePath(app.store,firstId,body.operation);
        if(!path)throw new HttpError(404,'This action did not reference an image file.');
        return json(res,await workspace.approveImage(firstId,body.operation,path));
      }
      if (sub === 'workspace' && subId === 'image' && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'choose one session workspace');
        app.recording(firstId);
        const path = referencedImagePath(app.store, firstId, url.searchParams.get('operation') ?? '');
        if (!path) throw new HttpError(404, 'This action did not reference an image file.');
        const image = await workspace.recordedImage(firstId, url.searchParams.get('operation') ?? '', path);
        res.writeHead(200, { 'content-type': image.mime, 'content-length': image.body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline', 'x-drishya-modified-at': image.modifiedAt });
        res.end(image.body);
        return;
      }
      // CONTENT-1: an image this recording captured inline, by content hash. The bytes never change, but they are the person's screenshots, so the browser must not keep them
      // on disk after the session (SEC-3 item 9): no-store, like every other response that carries captured content.
      if (sub === 'images' && subId && m === 'GET') {
        const ids = app.readingId(id).split('+');
        for (const key of ids) app.recording(key);
        const image = readImage(app.store, ids, subId);
        if (!image) throw new HttpError(404, 'No captured image with that hash in this recording.');
        res.writeHead(200, { 'content-type': image.mime, 'content-length': image.body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' });
        res.end(image.body);
        return;
      }
      // DATA-5: a file as Claude Code checkpointed it at the start of a turn; workspace approval required.
      if (sub === 'checkpoint' && subId && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'checkpoints are read per recording, not for a combined view');
        app.recording(firstId);
        return json(res, await readCheckpointFile(app.store, firstId, subId, (await workspace.restoreStatus(firstId)).approved));
      }
      // READ-7: a failed command, the next run of the same command and the edits between them.
      if (sub === 'fix-chain' && subId && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'fix chains are computed per recording, not for a combined view');
        app.recording(firstId);
        const chain = await app.history.fixChain(app.readingId(id), subId);
        if (!chain) throw new HttpError(404, 'no failure-to-later-run link for this command');
        return json(res, chain);
      }
      if (sub === 'since' && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'marks are kept per recording, not for a combined view');
        return json(res, await app.history.since(app.readingId(id), intParam(url, 'after', -1, -1, Number.MAX_SAFE_INTEGER), intParam(url, 'page', 0, 0, 1_000_000)));
      }
      if (sub === 'boundary' && m === 'GET') {
        if (id.includes('+')) throw new HttpError(400, 'marks are kept per recording, not for a combined view');
        app.recording(firstId);
        return json(res, { boundary: app.store.getBoundary(firstId) ?? null });
      }
      if (sub === 'boundary' && m === 'POST') {
        const rec = app.recording(firstId);
        if (id.includes('+')) throw new HttpError(400, 'marks are kept per recording, not for a combined view');
        const sequence = (await readJson(req)).sequence;
        const last = app.store.countObservations(firstId) - 1;
        if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < -1 || sequence > last) throw new HttpError(400, `sequence must be an integer from -1 to ${last}`);
        app.store.setBoundary(firstId, sequence, rec.revision ?? 0);
        return json(res, { boundary: app.store.getBoundary(firstId) });
      }
      if (sub === 'bookmarks' && m === 'GET') {app.recording(firstId);return json(res,app.store.bookmarkPage(firstId,intParam(url,'start',0,0,Number.MAX_SAFE_INTEGER),intParam(url,'count',25,1,50)));}
      if (sub === 'bookmarks' && m === 'POST') {
        const body = await readJson(req);
        app.recording(firstId);
        const step=body.step??0;
        if(typeof step!=='number'||!Number.isSafeInteger(step)||step<0)throw new HttpError(400,'Bookmark step must be a nonnegative integer');
        if(app.store.bookmarkPage(firstId,0,1).total>=1000)throw new HttpError(409,'Reading-note limit reached for this recording. Existing notes remain available.');
        // A note is user-typed text, so a pasted token gets the same policy as captured text.
        const note = redactText(String(body.note ?? '')).text.slice(0, 2000);
        return json(res, { id: app.store.addBookmark(firstId, step, note) });
      }
      if (sub === 'generated' && m === 'GET') return json(res, { generated: app.store.listGenerated(firstId) });
    }
    throw new HttpError(404, 'no such route');
  };

  let portFellBack = false;
  const listenOn = (wanted: number) => new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(wanted, host, () => {
      server.off('error', fail);
      ok();
    });
  });
  try { await listenOn(port); } catch (error) {
    if (!opts.portFallback || port === 0 || (error as { code?: string }).code !== 'EADDRINUSE') throw error;
    portFellBack = true;
    await listenOn(0);
  }
  const addr = server.address();
  if (addr && typeof addr === 'object') port = addr.port;
  const url = `http://127.0.0.1:${port}`;
  // Enrichment uses the existing passive, sealed ingest path; the server is already listening.
  void app.ingest.rescanLegacyCodex().catch((error: unknown) => reportDiagnostic('task-failed', { task: 'codex-legacy-rescan', ...errorFields(error) }));
  void app.ingest.rescanLegacyClaude().catch((error: unknown) => reportDiagnostic('task-failed', { task: 'claude-legacy-rescan', ...errorFields(error) }));
  running = {
    url,
    token,
    // The token travels in the fragment, which browsers never send to a server or a log.
    launchUrl: `${url}/#token=${token}`,
    openUrl: () => `${url}/#token=${issueLaunchCode()}`,
    portFellBack,
    activity: () => ({ viewers: clients.size, lastRequestAt, busy: openBusy }),
    app,
    server,
    close: async () => {
      opts.embedCodes?.clear();
      await controller.close();
      await new Promise<void>((ok) => {
        for (const c of clients.keys()) {
          removeClient(c);
          c.end();
        }
        sourceWatch.stop();
        app.ingest.off('change', onChange);
        app.ingest.off('health', onHealth);
        server.close(() => ok());
        server.closeAllConnections();
      });
      // Aborting a socket does not cancel discovery/import already awaiting disk I/O. Let
      // handlers finish before the caller closes SQLite, or they race a finalized statement.
      await gitReview.close();
      await Promise.allSettled([...inFlight]);
    },
  };
  return running;
}

function serveStatic(uiDir: string, pathname: string, res: ServerResponse) {
  if (!existsSync(uiDir)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Drishya</title><body style="font:14px system-ui;background:#0a0a0c;color:#e4e4e7;padding:40px">The UI is not built yet. Run <code>pnpm ui:build</code>, or <code>pnpm ui:dev</code> for development.</body>');
    return;
  }
  let rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  let file = resolve(uiDir, rel);
  if (!file.startsWith(resolve(uiDir) + sep) && file !== resolve(uiDir)) throw new HttpError(403, 'outside the UI directory');
  if (!existsSync(file) || statSync(file).isDirectory()) {
    rel = 'index.html';
    file = join(uiDir, rel);
  }
  const ext = extname(file);
  // Only content-hashed build assets are immutable. Public fixture/design files keep
  // their names across builds; a year-long cache otherwise shows obsolete recordings/UI.
  const hashedAsset = rel.startsWith(`assets${sep}`) && /-[\w-]{8,}\.[a-z0-9]+$/i.test(rel);
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': hashedAsset ? 'public, max-age=31536000, immutable' : 'no-store' });
  createReadStream(file).pipe(res);
}

/**
 * The response for a failed request. Messages are redacted: an upstream error (a model endpoint,
 * a parser) can quote content, and an error body is a sink like any other (audit A02).
 */
export function errorBody(e: unknown): { status: number; body: { error: string; loading?: true; busy?: true; workerFailed?: true } } {
  if (e instanceof HistoryLoading) return { status: 202, body: { error: 'loading', loading: true } };
  // SEC-4: a malformed percent-escape (`/%`, `/%zz`) makes decodeURIComponent throw. That is the caller's mistake, not a server fault.
  if (e instanceof URIError) return { status: 400, body: { error: 'malformed URL' } };
  // #603: the request thread does not wait long for a lock; the page asks again shortly.
  if (isBusyError(e)) return { status: 503, body: { error: 'The local database is busy. Try again in a moment.', busy: true } };
  // #632: a worker reached its heap limit. Only this request fails; the next one meets a worker with more room.
  if ((e as { code?: unknown } | null)?.code === OUT_OF_MEMORY) return { status: 503, body: { error: redactText(e instanceof Error ? e.message : 'A worker ran out of memory.').text.slice(0, 2000), workerFailed: true } };
  const status = e instanceof HttpError ? e.status : 500;
  const message = e instanceof Error ? e.message : 'error';
  return { status, body: { error: redactText(message).text.slice(0, 2000) } };
}

/** A request as a diagnostics task label: the method and the route's shape, without ids, paths or queries (#603). */
export function routeLabel(req: IncomingMessage): string {
  const parts = (req.url ?? '/').split('?')[0]!.split('/').filter(Boolean).slice(0, 4);
  // A lowercase word is a route name; anything else (and a recording's id) is replaced.
  const shape = parts.map((part, index) => /^[a-z][a-z0-9-]{0,31}$/.test(part) && !(index === 2 && parts[1] === 'recordings') ? part : ':id');
  return `${(req.method ?? 'GET').slice(0, 8)} /${shape.join('/')}`;
}

/** Every `drishya_session` value the request carries (at most 8, so a cookie flood costs nothing). */
function sessionsOf(req: IncomingMessage): string[] {
  const found: string[] = [];
  for (const m of (req.headers.cookie ?? '').matchAll(/(?:^|;\s*)drishya_session=([a-f0-9]+)/g)) if (found.length < 8) found.push(m[1]!);
  return found;
}

/** An integer query parameter, clamped to [min, max]; anything non-numeric is a 400, never NaN. */
function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^-?\d+$/.test(raw)) throw new HttpError(400, `${name} must be an integer`);
  return Math.min(max, Math.max(min, Number(raw)));
}

function json(res: ServerResponse, body: unknown, status = 200) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(s);
}

/** Bound socket work per turn too: a single multi-megabyte end() still stalls capture. */
async function historyJson(res: ServerResponse, bytes: Uint8Array) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': bytes.byteLength });
  async function* chunks() {
    for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
      yield bytes.subarray(offset, offset + 64 * 1024);
      await nextTurn();
    }
  }
  try { await pipeline(Readable.from(chunks()), res); }
  catch { if (!res.destroyed) res.destroy(); } // A disconnected reader must not produce a second JSON response.
}

async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new HttpError(413, 'body too large');
    chunks.push(c as Buffer);
  }
  if (!n) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function samePath(a: string, b: string) {
  const n = (p: string) => resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

export { recordingIdFor };
