import type {
  CheckpointProvider as ProtocolCheckpointProvider,
  SnapshotPackProvider as ProtocolSnapshotPackProvider,
  Mutation,
} from '@maayo/protocol';

export interface SavedMutation {
  mutation: Mutation;
  receivedAt: Date;
}

export interface MaayoStore {
  existsById(id: string): Promise<boolean>;
  saveAll(mutations: Mutation[]): Promise<SavedMutation[]>;
  /** Return mutations for channel and all sub-channels, since date, capped at limit. */
  findChanges(channel: string, since: Date | null, limit: number): Promise<SavedMutation[]>;
  /** Continue after a compound (receivedAt, mutationId) cursor, in ascending order. */
  findChangesByCursor?(
    channel: string,
    since: Date,
    lastMutationId: string,
    limit: number,
  ): Promise<SavedMutation[]>;
  /** Return false when this compound cursor predates retained replay history. */
  isCursorRetained?(channel: string, since: Date, lastMutationId: string): Promise<boolean>;
}

export interface ChannelAuthorizer {
  /** Resolve the trusted identity allowed to author writes for this channel. */
  resolveAuthorIdentityId?(request: unknown, channel: string): string | null | Promise<string | null>;
  canPush(request: unknown, channel: string): boolean | Promise<boolean>;
  canPull(request: unknown, channel: string): boolean | Promise<boolean>;
}

export type CheckpointProvider = ProtocolCheckpointProvider<unknown>;
export type SnapshotPackProvider = ProtocolSnapshotPackProvider<unknown>;
export type CheckpointProjectionKeyResolver = (
  request: unknown,
  channel: string,
) => string | Promise<string>;
