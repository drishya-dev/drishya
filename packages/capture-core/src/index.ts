import { createHash } from 'node:crypto';
import type { AdapterDescriptor, Availability, DiscoveredSource, Observation, ObservationKind } from '@drishya/contracts';
import { PRIVACY_POLICY_VERSION, sanitize } from '@drishya/privacy';

export * from './jsonl.ts';
export * from './intent.ts';
export * from './discover.ts';
import type { KnownSources } from './discover.ts';
export * from './code-mode.ts';
export * from './literal-plan.ts';
export * from './usage.ts';
export * from './local-file-url.ts';

/**
 * What an adapter produces from one source record, before privacy. It never leaves the ingest
 * path in this form: `seal()` sanitizes it, and only sealed observations are persisted.
 */
export interface RawObservation {
  recordId?: string;
  part: number;
  kind: ObservationKind | (string & {});
  sourceTime?: string;
  agentId: string;
  operationId?: string;
  correlation?: Observation['correlation'];
  workspaceRoot?: string;
  branchRef?: string;
  harnessVersion?: string;
  payload: Record<string, unknown>;
  availability?: Availability;
  /** The content belongs to a protected path (e.g. a read of `.env`); keep metadata only. */
  denyContent?: boolean;
  /** Payload keys that are content (redacted/omitted under denyContent); others are metadata. */
  contentKeys?: string[];
}

export interface ParseContext {
  recordingId: string;
  sourceId: string;
  sourcePath: string;
  /** Agent id every record in this source belongs to, for subagent companion files. */
  agentId?: string;
}

export interface RecordParser {
  /** Rebuild call-correlation state from already-stored observations after a restart. */
  prime(observations: Observation[]): void;
  /** Optional bounded side-file reads, before the synchronous parse and privacy seal. */
  prepare?(record: unknown): Promise<void>;
  /** Native side-file changes can arrive without another journal line. Results are sealed by ingest. */
  refresh?(): Promise<RawObservation[]>;
  parse(record: unknown): RawObservation[];
}

export interface SourceSet {
  /** The main journal. Its path identifies the recording. */
  main: string;
  /** Companion journals read with it, each with the agent it belongs to. */
  companions: { path: string; agentId: string }[];
}

export interface Adapter {
  descriptor: AdapterDescriptor;
  /** Optional harness-native identity, independent of which transcript variant was discovered. */
  identity?(path: string): string;
  /** Read a newer physical variant without changing the recording's original source identity. */
  readPath?(path: string): Promise<string>;
  /** Restore only validated, sanitized Drishya-owned inspection state, before discovery/source selection. */
  restoreCheckpoint?(path: string, checkpoint: unknown): void;
  /** Bounded JSON inspection state. Ingest seals it before persisting it with the source cursor. */
  checkpoint?(path: string): unknown;
  /** Nonfatal discovery diagnostics; never substitute an importable source for an unreadable one. */
  diagnostics?(): { code: string; message: string }[];
  /** Lists sources without importing them. Reads only the first records of each, and nothing of a journal `known` already has unchanged. */
  discover(known?: KnownSources): Promise<DiscoveredSource[]>;
  /** Resolves a main journal to its companion files. */
  sourceSet(mainPath: string): Promise<SourceSet>;
  createParser(ctx: ParseContext): RecordParser;
  /** True if these first records look like this adapter's journal format. */
  sniff(head: unknown[]): boolean;
}

export const shortHash = (s: string, n = 20) => createHash('sha256').update(s).digest('hex').slice(0, n);

/** Normalises a path for identity: forward slashes, and case-folded on Windows. */
export function normalizePathForId(p: string): string {
  const f = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? f.toLowerCase() : f;
}

export const recordingIdFor = (adapterId: string, mainPath: string) => 'rec_' + shortHash(`${adapterId}\u0000${normalizePathForId(mainPath)}`, 16);
export const sourceIdFor = (path: string) => 'src_' + shortHash(normalizePathForId(path), 16);

/**
 * Stable observation id: the same source record always yields the same id. Native record ids
 * win; otherwise generation + byte offset. Never a hash of content (engineering plan §3.1).
 */
export function observationId(adapterId: string, sourceId: string, generation: number, byteOffset: number, raw: Pick<RawObservation, 'recordId' | 'part'>): string {
  const ident = raw.recordId ? `r:${raw.recordId}` : `g${generation}:o${byteOffset}`;
  return 'obs_' + shortHash(`${adapterId}\u0000${sourceId}\u0000${ident}\u0000${raw.part}`, 24);
}

export interface SealInput {
  raw: RawObservation;
  recordingId: string;
  adapter: AdapterDescriptor;
  sourceId: string;
  generation: number;
  byteOffset: number;
  observedAt: string;
}

/** Applies the privacy policy. The only way a RawObservation becomes an Observation. */
export function seal(input: SealInput): Omit<Observation, 'receivedSequence'> {
  const { raw } = input;
  const contentKeys = new Set(raw.contentKeys ?? []);
  let payload: Record<string, unknown>;
  let omitted = false;
  const redactions: Observation['redactions'] = [];

  if (raw.denyContent && contentKeys.size) {
    const meta: Record<string, unknown> = {};
    const content: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw.payload)) (contentKeys.has(k) ? content : meta)[k] = v;
    const m = sanitize(meta);
    const c = sanitize(content, { denyContent: true });
    payload = { ...m.value, ...c.value };
    redactions.push(...m.redactions, ...c.redactions);
    omitted = true;
  } else {
    const s = sanitize(raw.payload);
    payload = s.value;
    redactions.push(...s.redactions);
    omitted = s.omitted;
  }
  const workspaceRoot = raw.workspaceRoot === undefined ? undefined : sanitize(raw.workspaceRoot).value;
  // Envelope fields are captured text too (audit A02): a branch, version or native id can carry a
  // token. Call and result ids pass through the same deterministic redaction, so they still pair.
  const envelopeNotes: Observation['redactions'] = [];
  const clean = (field: string, v: string | undefined) => {
    if (v === undefined) return undefined;
    const s = sanitize(v);
    for (const n of s.redactions) envelopeNotes.push({ ...n, field });
    return s.value;
  };
  const branchRef = clean('branchRef', raw.branchRef);
  const harnessVersion = clean('source.harnessVersion', raw.harnessVersion);
  const recordId = clean('source.recordId', raw.recordId);
  const agentId = clean('agentId', raw.agentId)!;
  const operationId = clean('operationId', raw.operationId);
  const correlation = raw.correlation ? { operationId: clean('correlation.operationId', raw.correlation.operationId)!, basis: raw.correlation.basis } : undefined;
  const sourceTime = clean('sourceTime', raw.sourceTime);
  let availability: Availability = raw.availability ?? 'complete';
  if (omitted && availability === 'complete') availability = 'partial';

  return {
    id: observationId(input.adapter.id, input.sourceId, input.generation, input.byteOffset, raw),
    recordingId: input.recordingId,
    source: {
      adapterId: input.adapter.id,
      adapterVersion: input.adapter.version,
      harnessVersion,
      sourceId: input.sourceId,
      generation: input.generation,
      recordId,
      byteOffset: input.byteOffset,
      part: raw.part,
    },
    sourceTime,
    observedAt: input.observedAt,
    workspaceRoot,
    branchRef,
    agentId,
    operationId,
    ...(correlation ? { correlation } : {}),
    kind: raw.kind,
    payload,
    privacyPolicyVersion: PRIVACY_POLICY_VERSION,
    redactions: [...envelopeNotes, ...redactions.map((r) => ({ ...r, field: `payload.${r.field}` }))],
    availability,
  };
}

/** Text from content that may be a string or an array of `{type:'text', text}` blocks. */
export function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((c) => (typeof c === 'string' ? c : c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .filter(Boolean);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}
