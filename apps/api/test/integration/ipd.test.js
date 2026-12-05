import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeApp, signIn } from '../helpers.js';

let ctx;
let clerk;
let doctor;
let nurse;
let billing;
let cashier;

const letters = (n) =>
  Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const key = () => `k-${crypto.randomUUID()}`;

beforeAll(async () => {
  ctx = makeApp();
  [clerk, doctor, nurse, billing, cashier] = await Promise.all(
    ['records', 'doctor', 'wardnurse', 'billing', 'cashier'].map((u) => signIn(ctx.app, u)),
  );
});
afterAll(async () => {
  await ctx.db.destroy();
});

async function patient(sex = 'male') {
  return (
    await clerk.post('/api/v1/patients', {
      firstName: cap(letters(7)),
      lastName: cap(letters(8)),
      sex,
      dateOfBirth: '1979-02-02',
      phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    })
  ).body;
}
async function board() {
  return Object.fromEntries((await doctor.get('/api/v1/ipd/beds')).body.data.map((w) => [w.code, w]));
}
const freeBed = async (code, skip = []) =>
  (await board())[code].beds.find((b) => b.status === 'available' && !skip.includes(b.id));
const admit = (who, body) => who.post('/api/v1/ipd/admissions', body).set('Idempotency-Key', key());

describe('admissions and beds', () => {
  it('admits from an outpatient visit: closes the visit, opens an inpatient one, bills the admission fee', async () => {
    const p = await patient();
    const opd = (await clerk.post('/api/v1/encounters', { patientId: p.id })).body;
    const ward = (await board()).MMW;
    const bed = ward.beds.find((b) => b.status === 'available');
    const r = await admit(doctor, {
      patientId: p.id,
      sourceEncounterId: opd.id,
      wardId: ward.id,
      bedId: bed.id,
      admittingDiagnosis: 'Community-acquired pneumonia',
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      admissionNumber: expect.stringMatching(/^ADM-\d{4}-\d{6}$/),
      status: 'admitted',
      ward: { code: 'MMW' },
      bed: { id: bed.id },
      sourceEncounterId: opd.id,
    });
    expect(r.body.bedHistory).toHaveLength(1);

    const old = (await doctor.get(`/api/v1/encounters/${opd.id}`)).body;
    expect(old.status).toBe('closed');
    expect(old.admission).toMatchObject({ id: r.body.id, status: 'admitted' });
    const enc = (await doctor.get(`/api/v1/encounters/${r.body.encounterId}`)).body;
    expect(enc).toMatchObject({ type: 'ipd', status: 'open', billingMode: 'bill_at_exit' });
    const bill = (await billing.get(`/api/v1/encounters/${r.body.encounterId}/bill`)).body;
    expect(bill.items.map((i) => i.code)).toContain('ADM-FEE');

    const after = (await board()).MMW.beds.find((b) => b.id === bed.id);
    expect(after).toMatchObject({ status: 'occupied', occupant: { admissionId: r.body.id, mrn: p.mrn } });

    const again = await admit(doctor, {
      patientId: p.id,
      wardId: ward.id,
      bedId: (await freeBed('MMW')).id,
      admittingDiagnosis: 'Pneumonia',
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_ADMITTED');
  });

  it('keeps male patients off the female ward and refuses an occupied bed', async () => {
    const p = await patient('male');
    const w = await board();
    const female = await admit(doctor, {
      patientId: p.id,
      wardId: w.FMW.id,
      bedId: w.FMW.beds.find((b) => b.status === 'available').id,
      admittingDiagnosis: 'Malaria',
    });
    expect(female.status).toBe(409);
    expect(female.body.error.code).toBe('WARD_GENDER');

    const taken = w.MMW.beds.find((b) => b.status === 'occupied');
    if (taken) {
      const r = await admit(doctor, {
        patientId: p.id,
        wardId: w.MMW.id,
        bedId: taken.id,
        admittingDiagnosis: 'Malaria',
      });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('BED_UNAVAILABLE');
    }
    // A bed from another ward is not accepted.
    const wrong = await admit(doctor, {
      patientId: p.id,
      wardId: w.MMW.id,
      bedId: w.PAED.beds[0].id,
      admittingDiagnosis: 'Malaria',
    });
    expect(wrong.status).toBe(400);
  });

  it('only prescribers admit, and the idempotency key is required', async () => {
    const p = await patient();
    const bed = await freeBed('MMW');
    const body = { patientId: p.id, wardId: (await board()).MMW.id, bedId: bed.id, admittingDiagnosis: 'Malaria' };
    expect((await admit(nurse, body)).status).toBe(403);
    expect((await admit(cashier, body)).status).toBe(403);
    expect((await doctor.post('/api/v1/ipd/admissions', body)).status).toBe(400);
  });

  it('transfers keep the bed history; the bed left goes to cleaning', async () => {
    const p = await patient('female');
    const w = await board();
    const first = w.FMW.beds.find((b) => b.status === 'available');
    const adm = (
      await admit(doctor, { patientId: p.id, wardId: w.FMW.id, bedId: first.id, admittingDiagnosis: 'Severe anaemia' })
    ).body;
    const second = await freeBed('FMW', [first.id]);
    const noReason = await nurse
      .post(`/api/v1/ipd/admissions/${adm.id}/transfer`, { bedId: second.id, reason: '' })
      .set('Idempotency-Key', key());
    expect(noReason.status).toBe(400);
    const moved = await nurse
      .post(`/api/v1/ipd/admissions/${adm.id}/transfer`, { bedId: second.id, reason: 'Nearer the nursing station' })
      .set('Idempotency-Key', key());
    expect(moved.status).toBe(200);
    expect(moved.body.bed.id).toBe(second.id);
    expect(moved.body.bedHistory).toHaveLength(2);
    expect(moved.body.bedHistory[0].to).toBeTruthy();
    expect(moved.body.bedHistory[1]).toMatchObject({ to: null, reason: 'Nearer the nursing station' });

    const beds = (await board()).FMW.beds;
    expect(beds.find((b) => b.id === first.id).status).toBe('cleaning');
    expect(beds.find((b) => b.id === second.id).status).toBe('occupied');

    // The ward nurse works the inpatient wards, not maternity.
    const mat = (await board()).MATW.beds.find((b) => b.status === 'available');
    const out = await nurse
      .post(`/api/v1/ipd/admissions/${adm.id}/transfer`, { bedId: mat.id, reason: 'Needs obstetric review' })
      .set('Idempotency-Key', key());
    expect(out.status).toBe(403);

    // Cleaned bed goes back into use.
    const clean = await nurse
      .post(`/api/v1/ipd/beds/${first.id}/status`, { status: 'available' })
      .set('Idempotency-Key', key());
    expect(clean.body.status).toBe('available');
  });

  it('manages bed status: never on an occupied bed, reasons for out of service, holds for one patient', async () => {
    const w = await board();
    const occupied = w.FMW.beds.find((b) => b.status === 'occupied') ?? w.MMW.beds.find((b) => b.status === 'occupied');
    const set = (bedId, body) => nurse.post(`/api/v1/ipd/beds/${bedId}/status`, body).set('Idempotency-Key', key());
    expect((await set(occupied.id, { status: 'cleaning' })).status).toBe(409);

    const bed = await freeBed('MMW');
    expect((await set(bed.id, { status: 'out_of_service' })).status).toBe(400);
    expect((await set(bed.id, { status: 'out_of_service', note: 'Broken side rail' })).body.status).toBe(
      'out_of_service',
    );
    expect((await set(bed.id, { status: 'available' })).body.status).toBe('available');

    // Reserved for one patient: someone else cannot take it; they can.
    const mine = await patient();
    const other = await patient();
    const until = new Date(Date.now() + 2 * 3600_000).toISOString();
    expect((await set(bed.id, { status: 'reserved', patientId: mine.id, until })).body.status).toBe('reserved');
    const shown = (await board()).MMW.beds.find((b) => b.id === bed.id);
    expect(shown.reservedFor).toMatchObject({ mrn: mine.mrn });
    const base = { wardId: w.MMW.id, bedId: bed.id, admittingDiagnosis: 'Diabetic ketoacidosis' };
    expect((await admit(doctor, { ...base, patientId: other.id })).body.error.code).toBe('BED_UNAVAILABLE');
    expect((await admit(doctor, { ...base, patientId: mine.id })).status).toBe(201);

    // Cashiers cannot change beds; the expiry job releases holds that ran out.
    expect(
      (await cashier.post(`/api/v1/ipd/beds/${bed.id}/status`, { status: 'cleaning' }).set('Idempotency-Key', key()))
        .status,
    ).toBe(403);
    const spare = await freeBed('MMW');
    await set(spare.id, { status: 'reserved', patientId: other.id, until });
    await ctx
      .db('beds')
      .where({ id: spare.id })
      .update({ reserved_until: new Date(Date.now() - 60_000) });
    const { releaseExpiredReservations } = await import('../../src/modules/ipd/service.js');
    expect(await releaseExpiredReservations(ctx.db)).toBeGreaterThanOrEqual(1);
    expect((await board()).MMW.beds.find((b) => b.id === spare.id).status).toBe('available');
  });

  it('lists current admissions and records them in the audit log', async () => {
    const p = await patient();
    const ward = (await board()).MMW;
    const adm = (
      await admit(doctor, {
        patientId: p.id,
        wardId: ward.id,
        bedId: (await freeBed('MMW')).id,
        admittingDiagnosis: 'Cellulitis of the leg',
      })
    ).body;
    const list = (await nurse.get(`/api/v1/ipd/admissions?wardId=${ward.id}&q=${p.mrn}`)).body.data;
    expect(list).toEqual([
      expect.objectContaining({ id: adm.id, mrn: p.mrn, ward: ward.name, diagnosis: 'Cellulitis of the leg' }),
    ]);
    expect((await cashier.get('/api/v1/ipd/admissions')).status).toBe(403);
    const audit = await ctx.db('audit_log').where({ entity_type: 'admission', entity_id: adm.id }).first();
    expect(audit).toBeTruthy();
  });
});
