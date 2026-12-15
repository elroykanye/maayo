import { canonicalJson } from './canonical-json';
import type { Cursor } from './changes';
import { isMaterializedRow, isMergeMetadata, type CheckpointMaterializedRow, type CheckpointMergeMetadata } from './checkpoint';

export const SNAPSHOT_PACK_PROTOCOL_VERSION = 2 as const;
type SnapshotPackVersion = 1 | typeof SNAPSHOT_PACK_PROTOCOL_VERSION;

export interface SnapshotPackIdentity {
  tenantId: string;
  channel: string;
  projectionKey: string;
  projectionRevision: string;
  schemaVersion: string;
  throughCursor: Cursor;
}

export interface SnapshotPackChunk {
  digest: string;
  rows: CheckpointMaterializedRow[];
  mergeMetadata: CheckpointMergeMetadata[];
}

export interface SnapshotPackChunkReference {
  digest: string;
  byteLength: number;
  rowCount: number;
  metadataCount: number;
}

export interface SnapshotPackManifest {
  protocolVersion: SnapshotPackVersion;
  identity: SnapshotPackIdentity;
  cacheKey: string;
  generation: string;
  createdAt: string;
  expiresAt: string;
  chunks: SnapshotPackChunkReference[];
  integrity: { algorithm: 'sha-256'; manifestDigest: string };
  deliveryToken?: string;
}

export interface SnapshotPackPayload {
  rows: CheckpointMaterializedRow[];
  mergeMetadata: CheckpointMergeMetadata[];
}

export interface BuiltSnapshotPack {
  manifest: SnapshotPackManifest;
  chunks: SnapshotPackChunk[];
}

export interface SnapshotPackProviderContext<TRequest = unknown> {
  request: TRequest;
  tenantId: string;
  channel: string;
  projectionKey: string;
  ifNoneMatch?: string;
  /** Opaque short-lived token returned with the manifest and replayed for chunk delivery. */
  deliveryToken?: string;
}

export interface SnapshotPackProvider<TRequest = unknown> {
  getSnapshotPackManifest(context: SnapshotPackProviderContext<TRequest>): Promise<SnapshotPackManifest | null>;
  getSnapshotPackChunk(
    context: SnapshotPackProviderContext<TRequest>,
    digest: string,
  ): Promise<SnapshotPackChunk | null>;
}

export interface SnapshotPackSourceResult extends SnapshotPackPayload {
  schemaVersion: string;
  projectionRevision: string;
  throughCursor: Cursor;
}

export interface SnapshotPackSource<TContext> {
  readSnapshot(context: TContext): Promise<SnapshotPackSourceResult>;
}

export interface SnapshotPackStore {
  getManifest(cacheKey: string): Promise<SnapshotPackManifest | undefined>;
  getChunk(digest: string): Promise<SnapshotPackChunk | undefined>;
  put(pack: BuiltSnapshotPack): Promise<void>;
}

export class MemorySnapshotPackStore implements SnapshotPackStore {
  private readonly manifests = new Map<string, { value: SnapshotPackManifest; expiresAt: number }>();
  private readonly chunks = new Map<string, { value: SnapshotPackChunk; expiresAt: number }>();
  private nextExpiry = Infinity;

  async getManifest(cacheKey: string): Promise<SnapshotPackManifest | undefined> {
    this.pruneExpired(Date.now());
    return this.manifests.get(cacheKey)?.value;
  }

  async getChunk(digest: string): Promise<SnapshotPackChunk | undefined> {
    this.pruneExpired(Date.now());
    return this.chunks.get(digest)?.value;
  }

  async put(pack: BuiltSnapshotPack): Promise<void> {
    const now = Date.now();
    this.pruneExpired(now);

    const expiresAt = Date.parse(pack.manifest.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return;

    this.manifests.set(pack.manifest.cacheKey, { value: pack.manifest, expiresAt });
    this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
    for (const chunk of pack.chunks) {
      const cached = this.chunks.get(chunk.digest);
      // An earlier delivery may still reference this chunk after the new pack expires.
      this.chunks.set(chunk.digest, { value: chunk, expiresAt: Math.max(cached?.expiresAt ?? expiresAt, expiresAt) });
    }
  }

  private pruneExpired(now: number): void {
    if (now < this.nextExpiry) return;

    this.nextExpiry = Infinity;
    for (const entries of [this.manifests, this.chunks]) {
      for (const [key, { expiresAt }] of entries) {
        if (expiresAt <= now) entries.delete(key);
        else this.nextExpiry = Math.min(this.nextExpiry, expiresAt);
      }
    }
  }
}

export class SnapshotPackService<TContext> {
  private readonly pending = new Map<string, Promise<SnapshotPackManifest>>();

  constructor(
    private readonly source: SnapshotPackSource<TContext>,
    private readonly store: SnapshotPackStore,
    private readonly options: BuildSnapshotPackOptions = {},
  ) {}

  async getOrCreate(
    context: TContext,
    identity: Omit<SnapshotPackIdentity, 'schemaVersion' | 'projectionRevision' | 'throughCursor'>,
  ): Promise<SnapshotPackManifest> {
    const snapshot = await this.source.readSnapshot(context);
    const completeIdentity: SnapshotPackIdentity = {
      ...identity,
      schemaVersion: snapshot.schemaVersion,
      projectionRevision: snapshot.projectionRevision,
      throughCursor: snapshot.throughCursor,
    };
    const cacheKey = snapshotPackCacheKey(completeIdentity);
    const pending = this.pending.get(cacheKey);
    if (pending) return pending;
    const manifest = this.loadOrBuild(cacheKey, completeIdentity, snapshot)
      .finally(() => { this.pending.delete(cacheKey); });
    this.pending.set(cacheKey, manifest);
    return manifest;
  }

  private async loadOrBuild(
    cacheKey: string,
    identity: SnapshotPackIdentity,
    snapshot: SnapshotPackPayload,
  ): Promise<SnapshotPackManifest> {
    const cached = await this.store.getManifest(cacheKey);
    const version = this.options.protocolVersion ?? SNAPSHOT_PACK_PROTOCOL_VERSION;
    if (cached?.protocolVersion === version && Date.parse(cached.expiresAt) > Date.now()) return cached;
    const pack = await buildSnapshotPack(identity, snapshot, this.options);
    await this.store.put(pack);
    return pack.manifest;
  }

  getChunk(digest: string): Promise<SnapshotPackChunk | undefined> {
    return this.store.getChunk(digest);
  }
}

export interface BuildSnapshotPackOptions {
  /** Emit version 1 during a rollout to clients that still require it. */
  protocolVersion?: SnapshotPackVersion;
  maxRowsPerChunk?: number;
  createdAt?: string;
  expiresAt?: string;
  ttlMs?: number;
  sign?: (manifestDigest: string, identity: SnapshotPackIdentity, expiresAt: string) => string | Promise<string>;
}

export async function buildSnapshotPack(
  identity: SnapshotPackIdentity,
  payload: SnapshotPackPayload,
  options: BuildSnapshotPackOptions = {},
): Promise<BuiltSnapshotPack> {
  assertIdentity(identity);
  const protocolVersion = options.protocolVersion ?? SNAPSHOT_PACK_PROTOCOL_VERSION;
  const maxRows = normalizeChunkSize(options.maxRowsPerChunk);
  const chunks: SnapshotPackChunk[] = [];
  const refs: SnapshotPackChunkReference[] = [];

  async function appendChunk(rows: CheckpointMaterializedRow[], mergeMetadata: CheckpointMergeMetadata[]): Promise<void> {
    const content = { rows, mergeMetadata };
    const encoded = encodedChunk(content, protocolVersion);
    const digest = await sha256HexBytes(encoded);
    chunks.push({ digest, ...content });
    refs.push({ digest, byteLength: encoded.byteLength, rowCount: rows.length, metadataCount: mergeMetadata.length });
  }

  const metadataByKey = new Map(payload.mergeMetadata.map((item) => [entityKey(item), item]));
  for (let offset = 0; offset < payload.rows.length; offset += maxRows) {
    const rows = payload.rows.slice(offset, offset + maxRows);
    const mergeMetadata = rows.flatMap((row) => {
      const item = metadataByKey.get(entityKey(row));
      if (!item) return [];
      metadataByKey.delete(entityKey(row));
      return [item];
    });
    await appendChunk(rows, mergeMetadata);
  }
  const remainingMetadata = [...metadataByKey.values()];
  for (let offset = 0; offset < remainingMetadata.length; offset += maxRows) {
    await appendChunk([], remainingMetadata.slice(offset, offset + maxRows));
  }
  if (chunks.length === 0) await appendChunk([], []);

  const createdAt = options.createdAt ?? new Date().toISOString();
  const expiresAt = options.expiresAt
    ?? new Date(Date.parse(createdAt) + (options.ttlMs ?? 5 * 60_000)).toISOString();
  if (!(Date.parse(expiresAt) > Date.parse(createdAt))) throw new Error('Snapshot pack expiry must follow creation');
  const core = {
    protocolVersion,
    identity,
    cacheKey: snapshotPackCacheKey(identity),
    createdAt,
    expiresAt,
    chunks: refs,
  } as const;
  const manifestDigest = await sha256Hex(canonicalJson(core, protocolVersion));
  const deliveryToken = options.sign
    ? await options.sign(manifestDigest, identity, expiresAt)
    : undefined;
  return {
    manifest: {
      ...core,
      generation: manifestDigest,
      integrity: { algorithm: 'sha-256', manifestDigest },
      ...(deliveryToken ? { deliveryToken } : {}),
    },
    chunks,
  };
}

export async function verifySnapshotPack(
  manifest: SnapshotPackManifest,
  chunks: readonly SnapshotPackChunk[],
  now = new Date(),
): Promise<void> {
  await verifySnapshotPackManifest(manifest, now);
  if (chunks.length !== manifest.chunks.length) throw new Error('Snapshot pack is incomplete');
  for (let index = 0; index < chunks.length; index += 1) {
    await verifySnapshotPackChunk(manifest, chunks[index], index);
  }
  verifySnapshotPackContents(manifest, chunks, now);
}

/** Validate a manifest before using any of its chunk references. */
export async function verifySnapshotPackManifest(manifest: SnapshotPackManifest, now = new Date()): Promise<void> {
  if (!isSnapshotPackManifest(manifest)) throw new Error('Invalid snapshot pack manifest');
  assertSnapshotPackNotExpired(manifest, now);
  const core = {
    protocolVersion: manifest.protocolVersion,
    identity: manifest.identity,
    cacheKey: manifest.cacheKey,
    createdAt: manifest.createdAt,
    expiresAt: manifest.expiresAt,
    chunks: manifest.chunks,
  };
  const manifestDigest = await sha256Hex(canonicalJson(core, manifest.protocolVersion));
  if (!constantTimeEqual(manifestDigest, manifest.integrity.manifestDigest)
    || manifest.generation !== manifestDigest) throw new Error('Snapshot pack manifest digest mismatch');
}

/** Verify one chunk against a previously verified manifest before caching it. */
export async function verifySnapshotPackChunk(
  manifest: SnapshotPackManifest,
  chunk: SnapshotPackChunk,
  index: number,
): Promise<void> {
  const reference = manifest.chunks[index];
  if (!reference || !isRecord(chunk)
    || !Array.isArray(chunk.rows) || !chunk.rows.every(isMaterializedRow)
    || !Array.isArray(chunk.mergeMetadata) || !chunk.mergeMetadata.every(isMergeMetadata)) {
    throw new Error(`Invalid snapshot chunk at index ${index}`);
  }
  const encoded = encodedChunk(chunk, manifest.protocolVersion);
  const digest = await sha256HexBytes(encoded);
  if (chunk.digest !== reference.digest || !constantTimeEqual(digest, reference.digest)) {
    throw new Error(`Snapshot chunk digest mismatch at index ${index}`);
  }
  if (encoded.byteLength !== reference.byteLength
    || chunk.rows.length !== reference.rowCount
    || chunk.mergeMetadata.length !== reference.metadataCount) {
    throw new Error(`Snapshot chunk metadata mismatch at index ${index}`);
  }
}

/** Check expiration, completeness and cross-chunk uniqueness after individual chunk verification. */
export function verifySnapshotPackContents(
  manifest: SnapshotPackManifest,
  chunks: readonly SnapshotPackChunk[],
  now = new Date(),
): void {
  assertSnapshotPackNotExpired(manifest, now);
  if (chunks.length !== manifest.chunks.length) throw new Error('Snapshot pack is incomplete');
  const rowKeys = new Set<string>();
  const metadataKeys = new Set<string>();
  for (const chunk of chunks) {
    assertUniqueChunkEntities(chunk.rows, rowKeys, 'row');
    assertUniqueChunkEntities(chunk.mergeMetadata, metadataKeys, 'merge metadata');
  }
}

function assertSnapshotPackNotExpired(manifest: SnapshotPackManifest, now: Date): void {
  if (Date.parse(manifest.expiresAt) <= now.getTime()) throw new Error('Snapshot pack delivery expired');
}

function assertUniqueChunkEntities(
  values: readonly { entityType: string; entityId: string }[],
  seen: Set<string>,
  kind: string,
): void {
  for (const value of values) {
    const key = entityKey(value);
    if (seen.has(key)) {
      throw new Error(`Duplicate snapshot ${kind}: ${value.entityType}/${value.entityId}`);
    }
    seen.add(key);
  }
}

export function snapshotPackCacheKey(identity: SnapshotPackIdentity): string {
  assertIdentity(identity);
  const cursor = identity.throughCursor;
  return [
    identity.tenantId,
    identity.channel,
    identity.projectionKey,
    identity.projectionRevision,
    identity.schemaVersion,
    cursor.lastReceivedAt ?? '',
    cursor.lastMutationId ?? '',
  ].map((part) => encodeURIComponent(part)).join('|');
}

export function isSnapshotPackManifest(value: unknown): value is SnapshotPackManifest {
  if (!isRecord(value) || (value.protocolVersion !== 1 && value.protocolVersion !== SNAPSHOT_PACK_PROTOCOL_VERSION)) return false;
  if (!isIdentity(value.identity) || value.cacheKey !== snapshotPackCacheKey(value.identity)) return false;
  if (!isNonEmpty(value.generation) || !isIso(value.createdAt) || !isIso(value.expiresAt)) return false;
  if (!Array.isArray(value.chunks) || !value.chunks.every(isChunkReference)) return false;
  return isRecord(value.integrity)
    && value.integrity.algorithm === 'sha-256'
    && value.integrity.manifestDigest === value.generation
    && /^[a-f0-9]{64}$/.test(value.generation);
}

function encodedChunk(chunk: SnapshotPackPayload, version: SnapshotPackVersion): Uint8Array {
  return new TextEncoder().encode(canonicalJson({ rows: chunk.rows, mergeMetadata: chunk.mergeMetadata }, version));
}

async function sha256Hex(value: string): Promise<string> {
  return sha256HexBytes(new TextEncoder().encode(value));
}

async function sha256HexBytes(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function assertIdentity(identity: SnapshotPackIdentity): void {
  if (!isIdentity(identity)) throw new Error('Invalid snapshot pack identity');
}

function isIdentity(value: unknown): value is SnapshotPackIdentity {
  if (!isRecord(value)) return false;
  const cursor = value.throughCursor;
  return ['tenantId', 'channel', 'projectionKey', 'projectionRevision', 'schemaVersion']
    .every((key) => isNonEmpty(value[key]))
    && isRecord(cursor)
    && ((cursor.lastMutationId === null && cursor.lastReceivedAt === null)
      || (isNonEmpty(cursor.lastMutationId) && isIso(cursor.lastReceivedAt)));
}

function isChunkReference(value: unknown): value is SnapshotPackChunkReference {
  return isRecord(value) && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && Number.isSafeInteger(value.byteLength) && Number(value.byteLength) >= 0
    && Number.isSafeInteger(value.rowCount) && Number(value.rowCount) >= 0
    && Number.isSafeInteger(value.metadataCount) && Number(value.metadataCount) >= 0;
}

function normalizeChunkSize(value: number | undefined): number {
  if (value === undefined) return 1_000;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('maxRowsPerChunk must be a positive integer');
  return value;
}

function entityKey(value: { entityType: string; entityId: string }): string {
  return `${value.entityType}\u0000${value.entityId}`;
}

function constantTimeEqual(first: string, second: string): boolean {
  if (first.length !== second.length) return false;
  let mismatch = 0;
  for (let index = 0; index < first.length; index += 1) mismatch |= first.charCodeAt(index) ^ second.charCodeAt(index);
  return mismatch === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIso(value: unknown): value is string {
  return isNonEmpty(value) && !Number.isNaN(Date.parse(value));
}
