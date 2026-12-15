import { BadRequestException, Controller, Post, Body, Req, Inject } from '@nestjs/common';
import type {
  BatchMutationsResponse,
  AcceptedMutation,
  RejectedMutation,
} from '@maayo/protocol';
import { readMutationBatch, SYSTEM_AUTHOR, validateMutation } from '@maayo/protocol';
import { MAAYO_OPTIONS } from './maayo.constants';
import type { MaayoModuleOptions } from './maayo.options';
import type { SavedMutation } from './interfaces';

@Controller('sync')
export class MutationsController {
  constructor(@Inject(MAAYO_OPTIONS) private readonly options: MaayoModuleOptions) {}

  @Post('mutations')
  async push(
    @Body() body: unknown,
    @Req() req: unknown,
  ): Promise<BatchMutationsResponse> {
    const rows = readMutationBatch(body);
    if (!rows) throw new BadRequestException('mutations must be an array of rows with string IDs');
    const { store, authorizer } = this.options;
    const accepted: AcceptedMutation[] = [];
    const rejected: RejectedMutation[] = [];
    const toSave: SavedMutation['mutation'][] = [];
    const seenIds = new Set<string>();

    for (const row of rows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      const result = validateMutation(row);
      if ('rejected' in result) {
        rejected.push(result.rejected);
        continue;
      }
      const { mutation } = result;

      if (mutation.authorIdentityId === SYSTEM_AUTHOR) {
        rejected.push({
          id: mutation.id,
          reason: 'reserved author identity',
          code: 'reserved_author',
        });
        continue;
      }

      if (authorizer && !(await authorizer.canPush(req, mutation.channel))) {
        rejected.push({ id: mutation.id, reason: `unauthorized for channel ${mutation.channel}` });
        continue;
      }

      if (authorizer) {
        const author = await authorizer.resolveAuthorIdentityId?.(req, mutation.channel);
        if (!author?.trim() || author !== mutation.authorIdentityId) {
          rejected.push({ id: mutation.id, reason: 'author does not match authenticated identity', code: 'author_mismatch' });
          continue;
        }
      }

      toSave.push(mutation);
    }

    if (toSave.length > 0) {
      const saved = await store.insertOrRead(toSave);
      const requested = new Map(toSave.map((mutation) => [mutation.id, mutation]));
      for (const { mutation, receivedAt } of saved) {
        const original = requested.get(mutation.id);
        if (!original) continue;
        if (original.channel !== mutation.channel || original.authorIdentityId !== mutation.authorIdentityId) {
          rejected.push({ id: original.id, reason: 'mutation ID already in use', code: 'mutation_id_conflict' });
          continue;
        }
        accepted.push({ id: mutation.id, receivedAt: receivedAt.toISOString() });
      }
    }

    return { accepted, rejected };
  }
}
