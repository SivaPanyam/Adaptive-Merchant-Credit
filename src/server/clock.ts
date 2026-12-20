export interface Clock {
  now(): Date;
  todayIso(timeZone?: string): string;
  isoOffsetDays(daysAgo: number, timeZone?: string): string;
  localHour(timeZone?: string): number;
}

export class SystemClock implements Clock {
  private fixedNowMs: number | null = null;

  constructor(fixedDate?: Date) {
    if (fixedDate) this.fixedNowMs = fixedDate.getTime();
  }

  now(): Date {
    return this.fixedNowMs !== null ? new Date(this.fixedNowMs) : new Date();
  }

  setFixedNow(date: Date | null) {
    this.fixedNowMs = date ? date.getTime() : null;
  }

  todayIso(timeZone = 'Asia/Kolkata'): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(this.now());
    const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
    const m = parts.find((p) => p.type === 'month')?.value ?? '12';
    const d = parts.find((p) => p.type === 'day')?.value ?? '16';
    return `${y}-${m}-${d}`;
  }

  isoOffsetDays(daysAgo: number, timeZone = 'Asia/Kolkata'): string {
    const base = new Date(`${this.todayIso(timeZone)}T00:00:00Z`);
    base.setUTCDate(base.getUTCDate() - daysAgo);
    return base.toISOString().slice(0, 10);
  }

  localHour(timeZone = 'Asia/Kolkata'): number {
    const hrStr = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hour12: false,
    }).format(this.now());
    const hr = Number(hrStr);
    return Number.isFinite(hr) ? hr % 24 : 0;
  }
}

export function isoDateInTimeZone(isoString: string, timeZone = 'Asia/Kolkata'): string {
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${isoString}`);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '12';
  const d = parts.find((p) => p.type === 'day')?.value ?? '16';
  return `${y}-${m}-${d}`;
}

export function daysBetweenIso(startIso: string, endIso: string): number {
  const a = new Date(`${startIso.slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${endIso.slice(0, 10)}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

export const systemClock = new SystemClock();
