export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Pakistan Standard Time is UTC+5 all year (no DST). */
export const PKT_OFFSET_MS = 5 * HOUR;

export function hourBucket(ms: number): number {
  return Math.floor(ms / HOUR);
}

export function pkHour(ms: number): number {
  return new Date(ms + PKT_OFFSET_MS).getUTCHours();
}

/** "8:40 PM" in Pakistan time. */
export function formatPkTime(ms: number): string {
  const d = new Date(ms + PKT_OFFSET_MS);
  const h24 = d.getUTCHours();
  const m = d.getUTCMinutes();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${h24 < 12 ? "AM" : "PM"}`;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}
