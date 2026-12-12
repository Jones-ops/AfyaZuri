import { describe, expect, it } from 'vitest';
import { chargeableDays } from '../../src/modules/ipd/billing.js';

// Census at noon Nairobi = 09:00Z.
describe('inpatient chargeable days', () => {
  it('charges each day the patient is in at the census time', () => {
    // Admitted 1 Dec 10:00 Nairobi (07:00Z): in at noon that day.
    expect(chargeableDays('2026-12-01T07:00:00Z', '2026-12-03T10:00:00Z', 12)).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
    ]);
  });

  it('starts the day after when admitted after the census, and stops before a census not reached', () => {
    // Admitted 1 Dec 15:00 Nairobi; now 3 Dec 11:00 Nairobi (08:00Z), before noon.
    expect(chargeableDays('2026-12-01T12:00:00Z', '2026-12-03T08:00:00Z', 12)).toEqual(['2026-12-02']);
    expect(chargeableDays('2026-12-01T12:00:00Z', '2026-12-01T20:00:00Z', 12)).toEqual([]);
  });

  it('follows the census hour, including midnight', () => {
    // Midnight census: 1 Dec 00:00 Nairobi = 30 Nov 21:00Z.
    expect(chargeableDays('2026-12-01T07:00:00Z', '2026-12-03T07:00:00Z', 0)).toEqual(['2026-12-02', '2026-12-03']);
  });
});
