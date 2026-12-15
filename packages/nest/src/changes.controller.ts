import {
  BadRequestException,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  NotImplementedException,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { CHECKPOINT_REQUIRED, type ChangesResponse, type Cursor } from '@maayo/protocol';
import { MAAYO_OPTIONS } from './maayo.constants';
import type { MaayoModuleOptions } from './maayo.options';
import type { SavedMutation } from './interfaces';

@Controller('sync')
export class ChangesController {
  constructor(@Inject(MAAYO_OPTIONS) private readonly options: MaayoModuleOptions) {}

  @Get('changes')
  async pull(
    @Query('channel') channel: string,
    @Query('since') since?: string,
    @Query('lastMutationId') lastMutationId?: string,
    @Query('limit') limitStr?: string,
    @Req() req: unknown = undefined,
    @Res({ passthrough: true }) res?: { header(name: string, value: string): unknown },
  ): Promise<ChangesResponse> {
    const { store, authorizer, defaultLimit = 500 } = this.options;

    if (authorizer && !(await authorizer.canPull(req, channel))) {
      throw new ForbiddenException(`unauthorized for channel ${channel}`);
    }

    const limit = clamp(parseInt(limitStr ?? String(defaultLimit), 10) || defaultLimit, 1, 2000);
    const hasSince = typeof since === 'string' && since.trim().length > 0;
    const hasLastMutationId = typeof lastMutationId === 'string' && lastMutationId.trim().length > 0;
    if (hasSince !== hasLastMutationId) {
      throw new BadRequestException('since and lastMutationId must be provided together');
    }

    const sinceDate = hasSince ? new Date(since) : null;
    if (sinceDate && Number.isNaN(sinceDate.getTime())) {
      throw new BadRequestException('since must be a valid ISO-8601 timestamp');
    }
    const after = sinceDate && hasLastMutationId ? { lastReceivedAt: sinceDate, lastMutationId } : null;

    let rows: SavedMutation[];
    if (store.readRetainedChanges) {
      const replay = await store.readRetainedChanges({ channel, after, limit: limit + 1 });
      if (replay.kind === 'checkpoint-required') {
        res?.header('Cache-Control', 'no-store');
        throw new ConflictException({
          code: CHECKPOINT_REQUIRED, channel,
          retainedLogFloor: replay.retainedLogFloor, checkpointPath: '/sync/checkpoint',
        });
      }
      rows = replay.rows;
    } else if (after) {
      if (store.isCursorRetained
        && !(await store.isCursorRetained(channel, after.lastReceivedAt, after.lastMutationId))) {
        res?.header('Cache-Control', 'no-store');
        throw new ConflictException({ code: CHECKPOINT_REQUIRED, channel });
      }
      if (!store.findChangesByCursor) {
        throw new NotImplementedException('store does not support compound-cursor pagination');
      }
      rows = await store.findChangesByCursor(channel, after.lastReceivedAt, after.lastMutationId, limit + 1);
    } else {
      rows = await store.findChanges(channel, null, limit + 1);
    }

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;

    return {
      channel,
      mutations: page.map((r) => r.mutation),
      cursor: buildCursor(page),
      hasMore,
    };
  }
}

function buildCursor(page: SavedMutation[]): Cursor {
  const last = page[page.length - 1];
  if (!last) return { lastMutationId: null, lastReceivedAt: null };
  return {
    lastMutationId: last.mutation.id,
    lastReceivedAt: last.receivedAt.toISOString(),
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}
