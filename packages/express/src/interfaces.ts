import type {
  CheckpointProvider as ProtocolCheckpointProvider,
  SnapshotPackProvider as ProtocolSnapshotPackProvider,
  Mutation,
  RetainedReplay,
  RetainedReplayRequest,
} from '@maayo/protocol';
import type { Request } from 'express';

export interface SavedMutation {
  mutation: Mutation;
  receivedAt: Date;
}

export interface MaayoStore {
  /**
   * Insert by unique mutation ID or read the committed winner. Return one
   * stored row per requested ID, with its original server receipt timestamp.
   * A duplicate must leave the stored row unchanged and let other IDs persist.
   */
  insertOrRead(mutations: Mutation[]): Promise<SavedMutation[]>;
  findChanges(channel: string, since: Date | null, limit: number): Promise<SavedMutation[]>;
  /** Use the same transaction or consistent read view for the retained floor and the ordered page. */
  readRetainedChanges?(request: RetainedReplayRequest): Promise<RetainedReplay<SavedMutation>>;
  /**
   * Continue after the compound (receivedAt, mutationId) cursor returned by Maayo.
   * Stores must order by receivedAt ASC, mutation id ASC and exclude the cursor row.
   */
  findChangesByCursor?(
    channel: string,
    since: Date,
    lastMutationId: string,
    limit: number,
  ): Promise<SavedMutation[]>;
  /** Legacy separate floor check. Use readRetainedChanges when archiving a live log. */
  isCursorRetained?(channel: string, since: Date, lastMutationId: string): Promise<boolean>;
}

export interface ChannelAuthorizer {
  /** Resolve the trusted identity allowed to author writes for this channel. */
  resolveAuthorIdentityId?(req: Request, channel: string): string | null | Promise<string | null>;
  canPush(req: Request, channel: string): boolean | Promise<boolean>;
  canPull(req: Request, channel: string): boolean | Promise<boolean>;
}

export type CheckpointProvider = ProtocolCheckpointProvider<Request>;
export type SnapshotPackProvider = ProtocolSnapshotPackProvider<Request>;
export type CheckpointProjectionKeyResolver = (
  req: Request,
  channel: string,
) => string | Promise<string>;

interface MaayoRouterBaseOptions {
  store: MaayoStore;
  authorizer?: ChannelAuthorizer;
  defaultLimit?: number;
  /** Optional Maayo snapshot-pack service. Requires both identity resolvers. */
  snapshotPackProvider?: SnapshotPackProvider;
  snapshotPackTenant?: (req: Request, channel: string) => string | Promise<string>;
  snapshotPackProjectionKey?: CheckpointProjectionKeyResolver;
}

export type MaayoRouterOptions = MaayoRouterBaseOptions & (
  | {
    checkpointProvider?: never;
    checkpointProjectionKey?: never;
  }
  | {
    /** Required because generic adapters cannot infer application projections or tables. */
    checkpointProvider: CheckpointProvider;
    /** Must partition checkpoints by every authorization input that can change visible rows. */
    checkpointProjectionKey: CheckpointProjectionKeyResolver;
  }
);
