import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nairobiDate, nairobiInstant, toCents } from '@afyazuri/shared';
import { chargeableDays, runDailyCharges } from '../../src/modules/ipd/billing.js';
import { makeApp, signIn } from '../helpers.js';

let ctx;
let clerk;
let doctor;
let nurse;
let cashier;
let labtech;
let myShift = null; // the cashier shift this file opened, closed again afterwards

const letters = (n) =>
  Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const key = () => `k-${crypto.randomUUID()}`;
const daysAgo = (n) => nairobiDate(new Date(Date.now() - n * 86_400_000));

beforeAll(async () => {
  ctx = makeApp();
  [clerk, doctor, nurse, cashier, labtech] = await Promise.all(
    ['records', 'doctor', 'wardnurse', 'cashier', 'labtech'].map((u) => signIn(ctx.app, u)),
  );
  const open = await ctx
    .db('cashier_shifts as s')
    .join('users as u', 'u.id', 's.cashier_id')
    .where({ 'u.username': 'cashier', 's.status': 'open' })
    .first('s.id');
  if (!open) {
    const s = await cashier.post('/api/v1/shifts', { openingFloat: '0' });
    expect(s.status).toBe(201);
    myShift = s.body.id;
  }
});
afterAll(async () => {
  if (myShift)
    await ctx.db('cashier_shifts').where({ id: myShift }).update({ status: 'closed', closed_at: ctx.db.fn.now() });
  await ctx.db.destroy();
});

async function patient() {
  return (
    await clerk.post('/api/v1/patients', {
      firstName: cap(letters(7)),
      lastName: cap(letters(8)),
      sex: 'male',
      dateOfBirth: '1969-09-09',
      phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    })
  ).body;
}
async function freeBed(code) {
  const ward = (await doctor.get('/api/v1/ipd/beds')).body.data.find((w) => w.code === code);
  return { ward, bed: ward.beds.find((b) => b.status === 'available') };
}
/** Admit to the male medical ward, then backdate the admission to 10:00 Nairobi `days` ago. */
async function admitDaysAgo(days) {
  const p = await patient();
  const { ward, bed } = await freeBed('MMW');
  const adm = (
    await doctor
      .post('/api/v1/ipd/admissions', {
        patientId: p.id,
        wardId: ward.id,
        bedId: bed.id,
        admittingDiagnosis: 'Cellulitis',
      })
      .set('Idempotency-Key', key())
  ).body;
  const at = nairobiInstant(daysAgo(days), 10);
  await ctx.db('admissions').where({ id: adm.id }).update({ admitted_at: at });
  await ctx.db('bed_assignments').where({ admission_id: adm.id }).update({ from_at: at });
  return { patient: p, admission: adm, at };
}
const billFor = (encounterId) => cashier.get(`/api/v1/encounters/${encounterId}/bill`).then((r) => r.body);
const pay = (billId, body) => cashier.post(`/api/v1/bills/${billId}/payments`, body).set('Idempotency-Key', key());

describe('inpatient daily charges', () => {
  it('posts the bed-day, nursing and doctor fees for each census day, once', async () => {
    const { admission, at } = await admitDaysAgo(3);
    const expected = chargeableDays(at, new Date(), 12);
    expect(expected.length).toBeGreaterThanOrEqual(3);
    await runDailyCharges({ db: ctx.db });
    const lines = (await billFor(admission.encounterId)).items.filter((i) => i.sourceType === 'ipd_day');
    expect(lines).toHaveLength(expected.length * 3);
    const bedDays = lines.filter((i) => i.code === 'BED-GEN');
    expect(bedDays).toHaveLength(expected.length);
    expect(bedDays[0]).toMatchObject({
      description: `Bed-day, Male Medical Ward, ${expected[0]}`,
      totalAmount: '1500.00',
    });
    expect(lines.filter((i) => i.code === 'NURS-DAY')).toHaveLength(expected.length);
    expect(lines.filter((i) => i.code === 'DOC-DAY')).toHaveLength(expected.length);

    // A second run (or a restarted server) adds nothing.
    await runDailyCharges({ db: ctx.db });
    expect((await billFor(admission.encounterId)).items.filter((i) => i.sourceType === 'ipd_day')).toHaveLength(
      lines.length,
    );

    const view = (await nurse.get(`/api/v1/ipd/admissions/${admission.id}/billing`)).body;
    expect(view.days).toHaveLength(expected.length * 3);
    expect(view.days[0]).toMatchObject({ date: expected[0], ward: 'Male Medical Ward' });
  });

  it('prices each bed-day by the ward the patient was in at the census', async () => {
    const { admission } = await admitDaysAgo(2);
    const { bed } = await freeBed('PAED');
    const moved = await nurse
      .post(`/api/v1/ipd/admissions/${admission.id}/transfer`, { bedId: bed.id, reason: 'Needs side room' })
      .set('Idempotency-Key', key());
    expect(moved.status).toBe(200);
    // Pretend the move happened yesterday at 06:00, before that day's noon census.
    const when = nairobiInstant(daysAgo(1), 6);
    await ctx.db('bed_assignments').where({ admission_id: admission.id }).whereNotNull('to_at').update({ to_at: when });
    await ctx.db('bed_assignments').where({ admission_id: admission.id }).whereNull('to_at').update({ from_at: when });
    await runDailyCharges({ db: ctx.db });
    const beds = (await billFor(admission.encounterId)).items.filter(
      (i) => i.sourceType === 'ipd_day' && i.description.startsWith('Bed-day'),
    );
    expect(beds.find((i) => i.description.endsWith(daysAgo(2)))).toMatchObject({
      code: 'BED-GEN',
      totalAmount: '1500.00',
    });
    expect(beds.find((i) => i.description.endsWith(daysAgo(1)))).toMatchObject({
      code: 'BED-PAED',
      totalAmount: '1200.00',
    });
  });
});

describe('deposits', () => {
  it('takes a deposit ahead of the charges on an inpatient bill only', async () => {
    const p = await patient();
    const opd = (await clerk.post('/api/v1/encounters', { patientId: p.id })).body;
    const opdBill = await billFor(opd.id);
    expect(opdBill.acceptsDeposit).toBe(false);
    const refused = await pay(opdBill.id, { method: 'cash', amount: '5000', deposit: true });
    expect(refused.body.error.code).toBe('NOT_A_DEPOSIT_BILL');

    const { ward, bed } = await freeBed('MMW');
    const adm = (
      await doctor
        .post('/api/v1/ipd/admissions', {
          patientId: p.id,
          sourceEncounterId: opd.id,
          wardId: ward.id,
          bedId: bed.id,
          admittingDiagnosis: 'Hypertensive urgency',
        })
        .set('Idempotency-Key', key())
    ).body;
    const bill = await billFor(adm.encounterId);
    expect(bill).toMatchObject({ acceptsDeposit: true, balance: '1000.00' }); // admission fee
    // Not a deposit: still capped at what is owed.
    expect((await pay(bill.id, { method: 'cash', amount: '5000' })).body.error.code).toBe('OVERPAYMENT');
    const dep = await pay(bill.id, { method: 'cash', amount: '5000', deposit: true });
    expect(dep.status).toBe(201);
    expect(dep.body.bill.balance).toBe('-4000.00');
    const view = (await cashier.get(`/api/v1/ipd/admissions/${adm.id}/billing`)).body;
    expect(view.bill).toMatchObject({ deposits: '5000.00', credit: '4000.00', aheadOfDeposit: false });
    expect((await billFor(adm.encounterId)).payments[0]).toMatchObject({ deposit: true });
  });

  it('alerts cashiers and the admitting doctor once a day when charges pass the deposit', async () => {
    const { admission } = await admitDaysAgo(3);
    const bill = await billFor(admission.encounterId);
    expect((await pay(bill.id, { method: 'cash', amount: '2000', deposit: true })).status).toBe(201);
    await runDailyCharges({ db: ctx.db });
    const after = (await cashier.get(`/api/v1/ipd/admissions/${admission.id}/billing`)).body.bill;
    expect(toCents(after.balance)).toBeGreaterThan(0);
    expect(after.aheadOfDeposit).toBe(true);
    const alerts = await ctx
      .db('notifications')
      .where({ type: 'ipd.deposit_exceeded' })
      .andWhere('link', `/ipd/admissions/${admission.id}`);
    const users = await ctx
      .db('users')
      .whereIn(
        'id',
        alerts.map((a) => a.user_id),
      )
      .pluck('username');
    expect(users).toEqual(expect.arrayContaining(['cashier', 'doctor']));
    await runDailyCharges({ db: ctx.db });
    expect(
      await ctx
        .db('notifications')
        .where({ type: 'ipd.deposit_exceeded', link: `/ipd/admissions/${admission.id}` })
        .count({ n: '*' })
        .first(),
    ).toMatchObject({ n: String(alerts.length) });
  });

  it('keeps the money view to billing and ward staff', async () => {
    const { admission } = await admitDaysAgo(0);
    expect((await labtech.get(`/api/v1/ipd/admissions/${admission.id}/billing`)).status).toBe(403);
  });
});
