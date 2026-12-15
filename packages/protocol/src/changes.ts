import type { Mutation } from './mutation';

export interface Cursor {
  /** ULID of the last mutation seen, null on first pull */
  lastMutationId: string | null;
  /** ISO-8601 server timestamp of the last mutation seen */
  lastReceivedAt: string | null;
}

export interface ChangesResponse {
  channel: string;
  mutations: Mutation[];
  cursor: Cursor;
  /** True when there are more pages available; client should re-pull immediately */
  hasMore: boolean;
}

/** Query params for GET /sync/changes */
export interface ChangesQuery {
  channel: string;
  /** ISO-8601 — primary component of the last-seen compound cursor. */
  since?: string;
  /** Mutation id paired with `since` to continue after timestamp ties. */
  lastMutationId?: string;
  /** Max mutations per response, default 500 */
  limit?: number;
}

/** Read the retained floor and the requested rows from one consistent view. */
export interface RetainedReplayRequest {
  channel: string;
  /** Null for a first pull. Otherwise read strictly after this compound cursor. */
  after: { lastReceivedAt: Date; lastMutationId: string } | null;
  /** Maximum rows to read, including the adapter's lookahead row. */
  limit: number;
}

export type RetainedReplay<T> =
  | { kind: 'available'; rows: T[] }
  | { kind: 'checkpoint-required'; retainedLogFloor: Cursor };
