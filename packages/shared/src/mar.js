// Medication administration schedule: when each dose of a prescription line falls due.
//
// Doses are given at the ward's standard times for the frequency (a facility can set its own
// with the `ipd.dose_times` setting). Times are Nairobi wall-clock hours; Kenya is UTC+3 all
// year (no daylight saving), so converting to an instant is a fixed offset.

/** Standard ward dose times (hour of day, Nairobi) per frequency. */
export const DEFAULT_DOSE_TIMES = {
  OD: [8],
  MANE: [8],
  NOCTE: [22],
  BD: [8, 20],
  TDS: [6, 14, 22],
  Q8H: [6, 14, 22],
  QID: [6, 12, 18, 22],
  Q6H: [0, 6, 12, 18],
  Q4H: [2, 6, 10, 14, 18, 22],
  WEEKLY: [8],
};

/** How late a dose can be given and still count as on time. */
export const DOSE_GRACE_MINUTES = 60;

const NAIROBI_OFFSET_H = 3;
const DAY_MS = 86_400_000;

/** The instant of hour `h` on Nairobi date `ymd`. @param {string} ymd @param {number} h */
export function nairobiInstant(ymd, h) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, h - NAIROBI_OFFSET_H));
}

/** Nairobi calendar date of an instant. @param {Date|string} t */
export const nairobiDate = (t) =>
  new Date(new Date(t).getTime() + NAIROBI_OFFSET_H * 3_600_000).toISOString().slice(0, 10);

/** Whether a frequency has fixed dose times (false for STAT and PRN). @param {string} frequency */
export const isScheduled = (frequency) => !['STAT', 'PRN'].includes(frequency);

/**
 * Due times of a prescription line on one Nairobi date, within the course.
 * The course runs from the time it was prescribed for `durationDays` (open-ended when null);
 * the first dose is the first standard time at or after prescribing.
 * @param {{frequency: string, start: Date|string, durationDays?: number|null, stoppedAt?: Date|string|null}} line
 * @param {string} ymd
 * @param {Record<string, number[]>} [times]
 * @returns {Date[]}
 */
export function doseSlots(line, ymd, times = DEFAULT_DOSE_TIMES) {
  if (!isScheduled(line.frequency)) return [];
  const hours = times[line.frequency] ?? DEFAULT_DOSE_TIMES[line.frequency];
  if (!hours) return [];
  const start = new Date(line.start).getTime();
  let end = line.durationDays ? start + line.durationDays * DAY_MS : Infinity;
  if (line.stoppedAt) end = Math.min(end, new Date(line.stoppedAt).getTime());
  if (line.frequency === 'WEEKLY') {
    // Same weekday as the course started (by Nairobi date).
    const days = Math.round((Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${nairobiDate(start)}T00:00:00Z`)) / DAY_MS);
    if (days < 0 || days % 7 !== 0) return [];
  }
  return hours.map((h) => nairobiInstant(ymd, h)).filter((t) => t.getTime() >= start - 5 * 60_000 && t.getTime() < end);
}

/**
 * Where a due dose stands now.
 * @param {Date|string} dueAt @param {Date} [now]
 * @returns {'upcoming'|'due'|'overdue'}
 */
export function slotState(dueAt, now = new Date()) {
  const t = new Date(dueAt).getTime();
  if (now.getTime() < t - DOSE_GRACE_MINUTES * 60_000) return 'upcoming';
  if (now.getTime() <= t + DOSE_GRACE_MINUTES * 60_000) return 'due';
  return 'overdue';
}

export const MAR_STATUSES = ['given', 'held', 'refused', 'missed', 'not_available'];
export const MAR_LABEL = {
  given: 'Given',
  held: 'Held',
  refused: 'Refused',
  missed: 'Missed',
  not_available: 'Not available',
};
