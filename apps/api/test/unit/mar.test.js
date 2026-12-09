import { describe, expect, it } from 'vitest';
import { doseSlots, nairobiDate, nairobiInstant, slotState } from '@afyazuri/shared';

const iso = (ds) => ds.map((d) => d.toISOString());

describe('medication schedule', () => {
  it('converts Nairobi hours to instants (UTC+3, no daylight saving)', () => {
    expect(nairobiInstant('2026-12-05', 8).toISOString()).toBe('2026-12-05T05:00:00.000Z');
    expect(nairobiInstant('2026-12-05', 0).toISOString()).toBe('2026-12-04T21:00:00.000Z');
    expect(nairobiDate('2026-12-04T21:30:00Z')).toBe('2026-12-05');
  });

  it('starts at the first standard time after prescribing and stops at the end of the course', () => {
    // TDS prescribed 10:00 Nairobi on 1 Dec for 2 days: 14:00 and 22:00 that day, then 3 a day, ending 10:00 on 3 Dec.
    const line = { frequency: 'TDS', start: '2026-12-01T07:00:00Z', durationDays: 2 };
    expect(iso(doseSlots(line, '2026-12-01'))).toEqual(['2026-12-01T11:00:00.000Z', '2026-12-01T19:00:00.000Z']);
    expect(doseSlots(line, '2026-12-02')).toHaveLength(3);
    expect(iso(doseSlots(line, '2026-12-03'))).toEqual(['2026-12-03T03:00:00.000Z']); // 06:00 only
    expect(doseSlots(line, '2026-12-04')).toHaveLength(0);
    expect(doseSlots(line, '2026-11-30')).toHaveLength(0);
  });

  it('stops when the line is cancelled, and has no fixed times for PRN or STAT', () => {
    const line = { frequency: 'QID', start: '2026-12-01T00:00:00Z', stoppedAt: '2026-12-02T10:00:00Z' };
    expect(doseSlots(line, '2026-12-02')).toHaveLength(2); // 06:00 and 12:00 Nairobi = 03:00Z, 09:00Z
    expect(doseSlots({ frequency: 'PRN', start: '2026-12-01T00:00:00Z' }, '2026-12-01')).toEqual([]);
    expect(doseSlots({ frequency: 'STAT', start: '2026-12-01T00:00:00Z' }, '2026-12-01')).toEqual([]);
  });

  it('gives weekly doses on the starting weekday, and uses facility dose times when set', () => {
    const weekly = { frequency: 'WEEKLY', start: '2026-12-01T04:00:00Z' };
    expect(doseSlots(weekly, '2026-12-08')).toHaveLength(1);
    expect(doseSlots(weekly, '2026-12-09')).toHaveLength(0);
    const od = { frequency: 'OD', start: '2026-12-01T00:00:00Z' };
    expect(iso(doseSlots(od, '2026-12-02', { OD: [9] }))).toEqual(['2026-12-02T06:00:00.000Z']);
  });

  it('marks doses upcoming, due (within an hour either side) or overdue', () => {
    const due = new Date('2026-12-05T05:00:00Z');
    expect(slotState(due, new Date('2026-12-05T03:30:00Z'))).toBe('upcoming');
    expect(slotState(due, new Date('2026-12-05T05:45:00Z'))).toBe('due');
    expect(slotState(due, new Date('2026-12-05T06:30:00Z'))).toBe('overdue');
  });
});
