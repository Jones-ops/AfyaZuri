import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nairobiDate, nairobiInstant, todayNairobi } from '@afyazuri/shared';
import { makeApp, signIn } from '../helpers.js';

let ctx;
let clerk;
let doctor;
let nurse;
let items;

const letters = (n) =>
  Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const key = () => `k-${crypto.randomUUID()}`;
const yesterday = () => nairobiDate(new Date(Date.now() - 86_400_000));

beforeAll(async () => {
  ctx = makeApp();
  [clerk, doctor, nurse] = await Promise.all(['records', 'doctor', 'wardnurse'].map((u) => signIn(ctx.app, u)));
  const rows = await ctx
    .db('items as i')
    .join('facilities as f', 'f.id', 'i.facility_id')
    .where('f.kmhfl_code', '99001')
    .whereIn('i.code', ['PARA500', 'AMOX500'])
    .select('i.id', 'i.code');
  items = Object.fromEntries(rows.map((r) => [r.code, r.id]));
});
afterAll(() => ctx.db.destroy());

/** An admitted patient (male medical ward) with an inpatient visit. */
async function admitted() {
  const p = (
    await clerk.post('/api/v1/patients', {
      firstName: cap(letters(7)),
      lastName: cap(letters(8)),
      sex: 'male',
      dateOfBirth: '1971-07-07',
      phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    })
  ).body;
  const ward = (await doctor.get('/api/v1/ipd/beds')).body.data.find((w) => w.code === 'MMW');
  const bed = ward.beds.find((b) => b.status === 'available');
  const adm = await doctor
    .post('/api/v1/ipd/admissions', {
      patientId: p.id,
      wardId: ward.id,
      bedId: bed.id,
      admittingDiagnosis: 'Pyelonephritis',
    })
    .set('Idempotency-Key', key());
  expect(adm.status).toBe(201);
  return { patient: p, admission: adm.body };
}

/** Prescribe on the inpatient visit, backdated so that yesterday's doses are all due. */
async function prescribe(admission, over = {}, daysAgo = 3) {
  const res = await doctor
    .post(`/api/v1/encounters/${admission.encounterId}/prescriptions`, {
      items: [
        {
          itemId: items.PARA500,
          doseValue: 1000,
          doseUnit: 'mg',
          route: 'oral',
          frequency: 'TDS',
          durationDays: 7,
          ...over,
        },
      ],
    })
    .set('Idempotency-Key', key());
  expect(res.status).toBe(201);
  await ctx
    .db('prescriptions')
    .where({ id: res.body.id })
    .update({ created_at: new Date(Date.now() - daysAgo * 86_400_000) });
  return res.body;
}

const mar = (admissionId, date) => nurse.get(`/api/v1/ipd/admissions/${admissionId}/mar?date=${date}`);
const chart = (who, admissionId, body) =>
  who.post(`/api/v1/ipd/admissions/${admissionId}/mar`, body).set('Idempotency-Key', key());

describe('medication administration record', () => {
  it('schedules doses from the prescription and charts each one once', async () => {
    const { admission } = await admitted();
    const rx = await prescribe(admission);
    const day = yesterday();
    const sheet = (await mar(admission.id, day)).body;
    expect(sheet.lines).toHaveLength(1);
    const line = sheet.lines[0];
    expect(line).toMatchObject({
      prescriptionItemId: rx.items[0].id,
      dose: '1000 mg',
      frequency: 'TDS',
      scheduled: true,
    });
    expect(line.slots.map((s) => s.dueAt)).toEqual([6, 14, 22].map((h) => nairobiInstant(day, h).toISOString()));
    expect(line.slots.every((s) => s.state === 'overdue')).toBe(true);

    const first = { prescriptionItemId: line.prescriptionItemId, scheduledFor: line.slots[0].dueAt, status: 'given' };
    const given = await chart(nurse, admission.id, first);
    expect(given.status).toBe(201);
    expect(given.body).toMatchObject({ status: 'given', dose: '1000 mg', route: 'oral' });
    const twice = await chart(nurse, admission.id, first);
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('ALREADY_CHARTED');

    // Not a dose time, and not yet due.
    const odd = await chart(nurse, admission.id, { ...first, scheduledFor: nairobiInstant(day, 9).toISOString() });
    expect(odd.body.error.code).toBe('NOT_A_DOSE_TIME');
    const tomorrow = nairobiDate(new Date(Date.now() + 2 * 86_400_000));
    const early = await chart(nurse, admission.id, {
      ...first,
      scheduledFor: nairobiInstant(tomorrow, 14).toISOString(),
    });
    expect(early.status).toBe(400);
    // Scheduled doses need their time.
    expect((await chart(nurse, admission.id, { ...first, scheduledFor: undefined })).status).toBe(400);

    const after = (await mar(admission.id, day)).body;
    expect(after.lines[0].slots[0]).toMatchObject({ state: 'given', entry: { recordedBy: expect.any(String) } });
    expect(after.summary).toMatchObject({ given: 1, overdue: 2 });
  });

  it('needs a reason when a dose is not given, and tells the admitting clinician', async () => {
    const { admission } = await admitted();
    await prescribe(admission);
    const line = (await mar(admission.id, yesterday())).body.lines[0];
    const body = { prescriptionItemId: line.prescriptionItemId, scheduledFor: line.slots[1].dueAt, status: 'refused' };
    expect((await chart(nurse, admission.id, body)).status).toBe(400);
    const ok = await chart(nurse, admission.id, { ...body, reason: 'Vomiting, refused oral medicine' });
    expect(ok.status).toBe(201);
    const note = await ctx
      .db('notifications')
      .where({ dedupe_key: `mar:${ok.body.id}` })
      .first();
    expect(note).toMatchObject({ severity: 'warning', title: expect.stringMatching(/dose refused/) });
  });

  it('voids an entry charted in error, keeping it on record, so the dose can be charted again', async () => {
    const { admission } = await admitted();
    await prescribe(admission);
    const day = yesterday();
    const line = (await mar(admission.id, day)).body.lines[0];
    const body = { prescriptionItemId: line.prescriptionItemId, scheduledFor: line.slots[2].dueAt, status: 'given' };
    const wrong = (await chart(nurse, admission.id, body)).body;
    const noReason = await nurse.post(`/api/v1/ipd/mar/${wrong.id}/void`, { reason: '' }).set('Idempotency-Key', key());
    expect(noReason.status).toBe(400);
    const v = await nurse
      .post(`/api/v1/ipd/mar/${wrong.id}/void`, { reason: 'Charted on the wrong patient' })
      .set('Idempotency-Key', key());
    expect(v.body.voided).toMatchObject({ reason: 'Charted on the wrong patient' });
    const slot = (await mar(admission.id, day)).body.lines[0].slots[2];
    expect(slot.state).toBe('overdue');
    expect(slot.voided).toHaveLength(1);
    expect((await chart(nurse, admission.id, body)).status).toBe(201);

    // The database refuses edits and deletes outright.
    await expect(
      ctx.db('medication_administrations').where({ id: wrong.id }).update({ status: 'held' }),
    ).rejects.toThrow(/can only be voided/);
    await expect(ctx.db('medication_administrations').where({ id: wrong.id }).delete()).rejects.toThrow(
      /cannot be deleted/,
    );
  });

  it('stops scheduling a cancelled medicine', async () => {
    const { admission } = await admitted();
    const rx = await prescribe(admission);
    await ctx
      .db('prescriptions')
      .where({ id: rx.id })
      .update({ created_at: new Date(Date.now() - 3 * 86_400_000) });
    const cancel = await doctor.post(`/api/v1/prescriptions/${rx.id}/cancel`, { reason: 'Switched to IV antibiotics' });
    expect(cancel.status).toBe(200);
    const tomorrow = nairobiDate(new Date(Date.now() + 86_400_000));
    expect((await mar(admission.id, tomorrow)).body.lines).toHaveLength(0);
    const today = (await mar(admission.id, todayNairobi())).body.lines[0];
    expect(today.stoppedAt).toBeTruthy();
    expect(today.stopReason).toBe('Switched to IV antibiotics');
  });

  it('charts as-needed doses when given, and a one-off dose only once', async () => {
    const { admission } = await admitted();
    await prescribe(admission, { frequency: 'PRN', durationDays: 3, quantity: 12 }, 0);
    const prn = (await mar(admission.id, todayNairobi())).body.lines[0];
    expect(prn).toMatchObject({ scheduled: false, slots: [] });
    const body = { prescriptionItemId: prn.prescriptionItemId, status: 'given', notes: 'Fever 38.9' };
    expect((await chart(nurse, admission.id, { ...body, scheduledFor: new Date().toISOString() })).status).toBe(400);
    expect((await chart(nurse, admission.id, body)).status).toBe(201);
    expect((await chart(nurse, admission.id, body)).status).toBe(201); // as needed: again later
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect((await chart(nurse, admission.id, { ...body, givenAt: future })).status).toBe(400);
    expect((await mar(admission.id, todayNairobi())).body.lines[0].asNeeded).toHaveLength(2);

    const { admission: a2 } = await admitted();
    await prescribe(a2, { itemId: items.AMOX500, doseValue: 500, frequency: 'STAT', durationDays: 1, quantity: 1 }, 0);
    const stat = (await mar(a2.id, todayNairobi())).body.lines[0];
    const sb = { prescriptionItemId: stat.prescriptionItemId, status: 'given' };
    expect((await chart(nurse, a2.id, sb)).status).toBe(201);
    expect((await chart(nurse, a2.id, sb)).body.error.code).toBe('ALREADY_CHARTED');
  });

  it('only ward nurses chart, only for prescribed medicines of this admission', async () => {
    const { admission } = await admitted();
    await prescribe(admission);
    const other = await admitted();
    const otherRx = await prescribe(other.admission);
    const line = (await mar(admission.id, yesterday())).body.lines[0];
    const body = { prescriptionItemId: line.prescriptionItemId, scheduledFor: line.slots[0].dueAt, status: 'given' };
    expect((await chart(doctor, admission.id, body)).status).toBe(403);
    const wrong = await chart(nurse, admission.id, { ...body, prescriptionItemId: otherRx.items[0].id });
    expect(wrong.status).toBe(400);
    expect((await nurse.post(`/api/v1/ipd/admissions/${admission.id}/mar`, body)).status).toBe(400); // idempotency key
  });
});

describe('ward notes', () => {
  it('nursing and ward-round notes are for admitted patients, by ward staff', async () => {
    const { admission } = await admitted();
    const note = (noteType) => ({ noteType, subjective: 'Comfortable overnight', plan: 'Continue antibiotics' });
    expect((await nurse.post(`/api/v1/encounters/${admission.encounterId}/notes`, note('nursing'))).status).toBe(201);
    expect((await doctor.post(`/api/v1/encounters/${admission.encounterId}/notes`, note('ward_round'))).status).toBe(
      201,
    );

    const p = (
      await clerk.post('/api/v1/patients', {
        firstName: cap(letters(7)),
        lastName: cap(letters(8)),
        sex: 'female',
        dateOfBirth: '1988-08-08',
        phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      })
    ).body;
    const opd = (await clerk.post('/api/v1/encounters', { patientId: p.id })).body;
    expect((await doctor.post(`/api/v1/encounters/${opd.id}/notes`, note('ward_round'))).status).toBe(400);
  });
});
