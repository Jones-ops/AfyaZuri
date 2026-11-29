import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { todayNairobi } from '@afyazuri/shared';
import { makeApp, signIn } from '../helpers.js';

let ctx;
let clerk;
let doctor;
let labtech;
let labsup;
let radiographer;
let radiologist;
let manager;
const today = todayNairobi();

const letters = (n) =>
  Array.from({ length: n }, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 26)]).join('');
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const key = () => `k-${crypto.randomUUID()}`;

beforeAll(async () => {
  ctx = makeApp();
  [clerk, doctor, labtech, labsup, radiographer, radiologist, manager] = await Promise.all(
    ['records', 'doctor', 'labtech', 'labsup', 'radiographer', 'radiologist', 'manager'].map((u) => signIn(ctx.app, u)),
  );
});
afterAll(() => ctx.db.destroy());

async function visit() {
  const p = (
    await clerk.post('/api/v1/patients', {
      firstName: cap(letters(7)),
      lastName: cap(letters(8)),
      sex: 'male',
      dateOfBirth: '1975-05-05',
      phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
    })
  ).body;
  return (await clerk.post('/api/v1/encounters', { patientId: p.id })).body;
}

/** An RBS test released, then its timestamps set so it took exactly `total` minutes (10 per stage, rest at verification). */
async function releasedRbs(total) {
  const e = await visit();
  const tests = (await doctor.get('/api/v1/lab/orderable-tests')).body.data;
  const o = (
    await doctor
      .post(`/api/v1/encounters/${e.id}/lab-orders`, { tests: [tests.find((t) => t.code === 'RBS').id] })
      .set('Idempotency-Key', key())
  ).body;
  const [label] = (await labtech.post(`/api/v1/lab-orders/${o.id}/collect`, {})).body.data;
  await labtech.post('/api/v1/lab-samples/receive', { accession: label.accession });
  const itemId = o.items[0].id;
  const comp = (await labtech.get(`/api/v1/lab-order-items/${itemId}/results`)).body.components[0];
  await labtech.post(`/api/v1/lab-order-items/${itemId}/results`, { values: [{ componentId: comp.id, value: 5.2 }] });
  await labsup.post(`/api/v1/lab-order-items/${itemId}/verify`);
  await ctx.db.raw(
    `UPDATE lab_order_items SET ordered_at = verified_at - make_interval(mins => ?),
       collected_at = verified_at - make_interval(mins => ?), received_at = verified_at - make_interval(mins => ?),
       resulted_at = verified_at - make_interval(mins => ?) WHERE id = ?`,
    [total, total - 10, total - 20, total - 30, itemId],
  );
}

describe('turnaround reports', () => {
  it('reports lab median, 90th percentile, share within target and stage times', async () => {
    const before = (await labsup.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}`)).body;
    const priorRbs = before.tests.find((t) => t.code === 'RBS')?.released ?? 0;
    await releasedRbs(40);
    await releasedRbs(60);
    const r = (await labsup.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}`)).body;
    const rbs = r.tests.find((t) => t.code === 'RBS');
    expect(rbs.released).toBe(priorRbs + 2);
    expect(rbs.targetMinutes).toBe(30);
    if (priorRbs === 0) {
      expect(rbs).toMatchObject({ medianMinutes: 50, p90Minutes: 58, withinTargetPct: 0 });
      expect(rbs.stages).toEqual({ collect: 10, receive: 10, result: 10, verify: 20 });
    }
    expect(r.released).toBeGreaterThanOrEqual(2);
  });

  it('reports imaging turnaround', async () => {
    const e = await visit();
    const studies = (await doctor.get('/api/v1/imaging/studies')).body.data;
    const o = (
      await doctor
        .post(`/api/v1/encounters/${e.id}/imaging-orders`, {
          studyId: studies.find((s) => s.code === 'CXR').id,
          clinicalIndication: 'Chest pain on exertion',
        })
        .set('Idempotency-Key', key())
    ).body;
    await radiographer.post(`/api/v1/imaging-orders/${o.id}/perform`, {});
    await radiologist.post(`/api/v1/imaging-orders/${o.id}/report`, {
      findings: 'Clear lung fields, normal heart size.',
      impression: 'Normal.',
    });
    await radiologist.post(`/api/v1/imaging-orders/${o.id}/release`);
    await ctx.db.raw("UPDATE imaging_orders SET created_at = released_at - interval '120 minutes' WHERE id = ?", [
      o.id,
    ]);
    const r = (await radiologist.get(`/api/v1/reports/turnaround?kind=imaging&from=${today}&to=${today}`)).body;
    const cxr = r.studies.find((s) => s.code === 'CXR');
    expect(cxr.released).toBeGreaterThanOrEqual(1);
    expect(cxr.targetMinutes).toBe(240);
    expect(cxr.withinTargetPct).toBeGreaterThan(0);
  });

  it('shows each department only its own times; exports are for those allowed to export', async () => {
    // The lab supervisor reads operational reports, so sees both; the radiologist only imaging.
    expect((await labsup.get(`/api/v1/reports/turnaround?kind=imaging&from=${today}&to=${today}`)).status).toBe(200);
    expect((await radiologist.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}`)).status).toBe(403);
    expect((await clerk.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}`)).status).toBe(403);
    expect((await labsup.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}&format=csv`)).status).toBe(
      403,
    );
    const csv = await manager.get(`/api/v1/reports/turnaround?kind=lab&from=${today}&to=${today}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.text.slice(1).split('\r\n')[0]).toMatch(/^Code,Test,Section,Target \(min\),Released,Median/);
  });
});
