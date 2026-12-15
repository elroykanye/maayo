import type { Mutation, RejectedMutation } from './mutation';

export const INVALID_MUTATION = 'invalid_mutation';
export const INVALID_MUTATION_PAYLOAD = 'invalid_payload';

type MutationCandidate = Record<string, unknown> & { id: string };
type MutationValidation = { mutation: Mutation } | { rejected: RejectedMutation };

const requiredTextFields = ['channel', 'entityType', 'entityId', 'authorIdentityId', 'deviceId'] as const;
const operations = new Set(['CREATE', 'UPDATE', 'DELETE', 'PATCH']);
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:0\d|1[0-7]):[0-5]\d|[+-]18:00)$/;

/** Every row must have a string ID to report an individual result. */
export function readMutationBatch(body: unknown): MutationCandidate[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.mutations)) return;
  if (!body.mutations.every((row): row is MutationCandidate => isRecord(row) && typeof row.id === 'string')) return;
  return body.mutations;
}

export function validateMutation(row: MutationCandidate): MutationValidation {
  const reject = (reason: string, code = INVALID_MUTATION): { rejected: RejectedMutation } => ({
    rejected: { id: row.id, reason, code },
  });
  if (!row.id.trim()) return reject('id is required');
  if (row.id.length > 26) return reject('id must be at most 26 characters');
  for (const field of requiredTextFields) {
    const value = row[field];
    if (!isNonBlankString(value)) return reject(`${field} is required`);
    if (value.length > 255) return reject(`${field} must be at most 255 characters`);
  }
  if (typeof row.op !== 'string' || !operations.has(row.op)) return reject('op is not supported');
  if (typeof row.clientTs !== 'string' || !validTimestamp(row.clientTs)) {
    return reject('clientTs must be an ISO-8601 timestamp with an offset');
  }
  const parentIds = row.parentIds === undefined ? [] : row.parentIds;
  if (!Array.isArray(parentIds) || !parentIds.every(isNonBlankString)) return reject('parentIds must contain non-blank strings');
  const payload = row.op === 'DELETE' && row.payload === undefined ? '{}' : row.payload;
  if (typeof payload !== 'string' || !validPayload(payload, row.op === 'DELETE')) {
    return reject('payload must encode a JSON object or be empty for DELETE', INVALID_MUTATION_PAYLOAD);
  }
  return { mutation: { ...row, payload, parentIds } as unknown as Mutation };
}

function validTimestamp(value: string): boolean {
  if (!isoTimestamp.test(value) || Number.isNaN(Date.parse(value))) return false;
  const date = value.slice(0, 10);
  return new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);
}

function validPayload(text: string, isDelete: boolean): boolean {
  if (isDelete && !text.trim()) return true;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) || (isDelete && value === null);
  } catch {
    return false;
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
