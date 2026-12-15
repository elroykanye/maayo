const zonedInstant = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-](?:(?:0\d|1[0-7]):[0-5]\d|18:00))$/;

/** Order valid zoned timestamps by instant, keeping legacy values deterministic. */
export function compareInstants(left: string, right: string): number {
  if (left === right) return 0;
  const a = parseInstant(left);
  const b = parseInstant(right);
  if (a && b) {
    return a.milliseconds - b.milliseconds || a.subMillisecondNanoseconds - b.subMillisecondNanoseconds;
  }
  // Missing and malformed legacy values precede real instants. Keep an
  // ordinal order within that group so comparisons remain transitive.
  if (a) return 1;
  if (b) return -1;
  return left < right ? -1 : 1;
}

function parseInstant(value: string): { milliseconds: number; subMillisecondNanoseconds: number } | undefined {
  const match = zonedInstant.exec(value);
  if (!match) return;
  const [, dateTime, fraction = '', offset] = match;
  const padded = fraction.padEnd(9, '0');
  // Date supplies the Gregorian conversion with millisecond precision.
  // Keep the remaining fractional digits separately for merge ordering.
  const wallTime = `${dateTime}.${padded.slice(0, 3)}Z`;
  const date = new Date(wallTime);
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds) || date.toISOString() !== wallTime) return;
  const offsetMinutes = offset === 'Z' ? 0
    : (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4))) * (offset[0] === '-' ? -1 : 1);
  return { milliseconds: milliseconds - offsetMinutes * 60_000, subMillisecondNanoseconds: Number(padded.slice(3)) };
}
