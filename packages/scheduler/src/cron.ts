import { ValidationError } from '@meowdeploy/shared';

const PRESETS: Readonly<Record<string, string>> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

export interface ParsedCronExpression {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseTokenValue(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): number {
  const upper = raw.toUpperCase();
  let value: number;
  if (names && upper in names) {
    value = names[upper]!;
  } else if (/^\d+$/.test(upper)) {
    value = Number.parseInt(upper, 10);
  } else {
    throw new ValidationError(`Invalid cron value '${raw}'.`);
  }
  if (mapSevenToZero && value === 7) value = 0;
  if (value < min || value > max) {
    throw new ValidationError(`Cron value '${raw}' is out of range [${min}, ${max}].`);
  }
  return value;
}

function parseField(
  field: string,
  min: number,
  max: number,
  label: string,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  if (!trimmed) {
    throw new ValidationError(`Cron ${label} field is empty.`);
  }
  const values = new Set<number>();
  const isWildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new ValidationError(`Invalid cron step syntax '${part}' in ${label}.`);
    }
    const rangePart = slashParts[0]!;
    const stepStr = slashParts[1];
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new ValidationError(`Invalid cron step '${stepStr}' in ${label}.`);
      }
      step = Number.parseInt(stepStr, 10);
      if (step < 1 || step > max - min + 1) {
        throw new ValidationError(`Cron step '${stepStr}' is out of range in ${label}.`);
      }
    }

    let start = min;
    let end = max;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        throw new ValidationError(`Invalid cron range '${rangePart}' in ${label}.`);
      }
      start = parseTokenValue(bounds[0]!, min, max, names, mapSevenToZero);
      end = parseTokenValue(bounds[1]!, min, max, names, mapSevenToZero);
      if (start > end) {
        throw new ValidationError(`Cron range '${rangePart}' start exceeds end in ${label}.`);
      }
    } else {
      start = parseTokenValue(rangePart, min, max, names, mapSevenToZero);
      end = stepStr !== undefined ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new ValidationError(`Cron ${label} field produced no valid values.`);
  }
  return { values, isWildcard };
}

export function validateTimezone(timezone: string): string {
  const tz = timezone.trim();
  if (!tz) {
    throw new ValidationError('Timezone must not be empty.');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    throw new ValidationError(`Invalid IANA timezone '${tz}'.`);
  }
}

export function parseCronExpression(rawExpression: string): ParsedCronExpression {
  const trimmed = rawExpression.trim();
  if (!trimmed) {
    throw new ValidationError('Cron expression must not be empty.');
  }
  const expanded = PRESETS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) {
    throw new ValidationError(
      `Cron expression must have exactly 5 fields (minute hour dom month dow), got ${parts.length}.`,
    );
  }

  const minutes = parseField(parts[0]!, 0, 59, 'minute');
  const hours = parseField(parts[1]!, 0, 23, 'hour');
  const dom = parseField(parts[2]!, 1, 31, 'day-of-month');
  const months = parseField(parts[3]!, 1, 12, 'month', MONTH_NAMES);
  const dow = parseField(parts[4]!, 0, 7, 'day-of-week', DOW_NAMES, true);

  return {
    expression: trimmed,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domWildcard: dom.isWildcard,
    dowWildcard: dow.isWildcard,
  };
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function getLocalParts(date: Date, formatter: Intl.DateTimeFormat): LocalParts {
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number.parseInt(part.value, 10);
    else if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') {
      hour = Number.parseInt(part.value, 10);
      if (hour === 24) hour = 0;
    } else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function matchesDay(cron: ParsedCronExpression, dom: number, dow: number): boolean {
  const domMatch = cron.daysOfMonth.has(dom);
  const dowMatch = cron.daysOfWeek.has(dow);
  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dowMatch;
  if (cron.dowWildcard) return domMatch;
  // Standard Vixie cron semantics: OR when both DOM and DOW are restricted.
  return domMatch || dowMatch;
}

/**
 * Computes the next UTC Date strictly after `fromDate` that matches `cron` in `timezone`.
 * Uses minute-precision jumping across months/days/hours for fast DST-safe calculation.
 */
export function getNextCronRun(
  cronOrExpr: ParsedCronExpression | string,
  timezone = 'UTC',
  fromDate: Date = new Date(),
): Date {
  const cron = typeof cronOrExpr === 'string' ? parseCronExpression(cronOrExpr) : cronOrExpr;
  const tz = validateTimezone(timezone);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  });

  // Start at the next whole minute strictly after `fromDate`.
  const candidateMs = Math.floor(fromDate.getTime() / 60_000) * 60_000 + 60_000;
  const maxYear = fromDate.getUTCFullYear() + 5;
  let currentMs = candidateMs;

  while (true) {
    const candidate = new Date(currentMs);
    if (candidate.getUTCFullYear() > maxYear) {
      throw new ValidationError(
        `Cron expression '${cron.expression}' has no matching run within 5 years in timezone '${tz}'.`,
      );
    }

    const parts = getLocalParts(candidate, formatter);
    if (!cron.months.has(parts.month)) {
      currentMs += 24 * 60 * 60_000 - parts.hour * 60 * 60_000 - parts.minute * 60_000;
      continue;
    }
    if (!matchesDay(cron, parts.day, parts.weekday)) {
      currentMs += 24 * 60 * 60_000 - parts.hour * 60 * 60_000 - parts.minute * 60_000;
      // Guard DST fall-back/spring-forward so we don't overshoot minute 00.
      if (currentMs <= candidate.getTime()) currentMs = candidate.getTime() + 60_000;
      continue;
    }
    if (!cron.hours.has(parts.hour)) {
      currentMs += Math.max(60_000, (60 - parts.minute) * 60_000);
      continue;
    }
    if (!cron.minutes.has(parts.minute)) {
      currentMs += 60_000;
      continue;
    }

    return candidate;
  }
}
