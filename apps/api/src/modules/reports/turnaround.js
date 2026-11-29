import '../../lib/db-types.js';
// Turnaround times (TAT) for lab tests and imaging studies released in a date range (Nairobi
// days): count, median and 90th percentile from order to release, share within the target, and
// the average time spent at each stage, so delays can be traced to collection, transport,
// analysis or verification. Also what is open and already overdue right now.
import { facilityOf } from '../billing/service.js';

const TZ = 'Africa/Nairobi';
/** Minutes between two timestamps, as SQL. */
const mins = (expr) => `(EXTRACT(EPOCH FROM (${expr})) / 60)`;
const r1 = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);

/** @param {{db: import('knex').Knex}} deps @param {any} auth @param {{from: string, to: string}} q */
export async function labTurnaround({ db }, auth, q) {
  const f = facilityOf(auth);
  const total = mins('i.verified_at - i.ordered_at');
  const { rows } = await db.raw(
    `SELECT t.code, t.name, t.section, t.tat_minutes AS target,
            count(*)::int AS released,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY ${total}) AS median,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY ${total}) AS p90,
            avg((${total} <= t.tat_minutes)::int)::float AS within,
            avg(${mins('i.collected_at - i.ordered_at')}) AS to_collect,
            avg(${mins('i.received_at - i.collected_at')}) AS to_receive,
            avg(${mins('i.resulted_at - i.received_at')}) AS to_result,
            avg(${mins('i.verified_at - i.resulted_at')}) AS to_verify,
            count(*) FILTER (WHERE i.critical)::int AS critical,
            count(*) FILTER (WHERE i.amended)::int AS amended
     FROM lab_order_items i
     JOIN lab_orders o ON o.id = i.order_id
     JOIN lab_tests t ON t.id = i.test_id
     WHERE o.facility_id = ? AND i.status = 'verified'
       AND (i.verified_at AT TIME ZONE '${TZ}')::date BETWEEN ? AND ?
     GROUP BY t.id
     ORDER BY t.section, t.name`,
    [f, q.from, q.to],
  );
  const { rows: open } = await db.raw(
    `SELECT t.name, count(*)::int AS open,
            count(*) FILTER (WHERE ${mins('now() - i.ordered_at')} > t.tat_minutes)::int AS overdue
     FROM lab_order_items i JOIN lab_orders o ON o.id = i.order_id JOIN lab_tests t ON t.id = i.test_id
     WHERE o.facility_id = ? AND i.status IN ('ordered', 'collected', 'received', 'resulted')
     GROUP BY t.id ORDER BY overdue DESC, t.name`,
    [f],
  );
  const released = rows.reduce((s, r) => s + r.released, 0);
  return {
    from: q.from,
    to: q.to,
    released,
    withinTarget: released ? r1((rows.reduce((s, r) => s + r.within * r.released, 0) / released) * 100) : null,
    tests: rows.map((r) => ({
      code: r.code,
      name: r.name,
      section: r.section,
      targetMinutes: r.target,
      released: r.released,
      medianMinutes: r1(r.median),
      p90Minutes: r1(r.p90),
      withinTargetPct: r1(r.within * 100),
      stages: {
        collect: r1(r.to_collect),
        receive: r1(r.to_receive),
        result: r1(r.to_result),
        verify: r1(r.to_verify),
      },
      critical: r.critical,
      amended: r.amended,
    })),
    open: open.map((o) => ({ name: o.name, open: o.open, overdue: o.overdue })),
  };
}

/** @param {{db: import('knex').Knex}} deps @param {any} auth @param {{from: string, to: string}} q */
export async function imagingTurnaround({ db }, auth, q) {
  const f = facilityOf(auth);
  const total = mins('o.released_at - o.created_at');
  const { rows } = await db.raw(
    `SELECT s.code, s.name, s.modality, s.tat_minutes AS target,
            count(*)::int AS released,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY ${total}) AS median,
            percentile_cont(0.9) WITHIN GROUP (ORDER BY ${total}) AS p90,
            avg((${total} <= s.tat_minutes)::int)::float AS within,
            avg(${mins('o.performed_at - o.created_at')}) AS to_perform,
            avg(${mins('o.reported_at - o.performed_at')}) AS to_report,
            avg(${mins('o.released_at - o.reported_at')}) AS to_release,
            count(*) FILTER (WHERE o.amended)::int AS amended
     FROM imaging_orders o JOIN imaging_studies s ON s.id = o.study_id
     WHERE o.facility_id = ? AND o.status = 'released'
       AND (o.released_at AT TIME ZONE '${TZ}')::date BETWEEN ? AND ?
     GROUP BY s.id ORDER BY s.modality, s.name`,
    [f, q.from, q.to],
  );
  const { rows: open } = await db.raw(
    `SELECT s.name, count(*)::int AS open,
            count(*) FILTER (WHERE ${mins('now() - o.created_at')} > s.tat_minutes)::int AS overdue
     FROM imaging_orders o JOIN imaging_studies s ON s.id = o.study_id
     WHERE o.facility_id = ? AND o.status IN ('ordered', 'scheduled', 'performed', 'reported')
     GROUP BY s.id ORDER BY overdue DESC, s.name`,
    [f],
  );
  const released = rows.reduce((s, r) => s + r.released, 0);
  return {
    from: q.from,
    to: q.to,
    released,
    withinTarget: released ? r1((rows.reduce((s, r) => s + r.within * r.released, 0) / released) * 100) : null,
    studies: rows.map((r) => ({
      code: r.code,
      name: r.name,
      modality: r.modality,
      targetMinutes: r.target,
      released: r.released,
      medianMinutes: r1(r.median),
      p90Minutes: r1(r.p90),
      withinTargetPct: r1(r.within * 100),
      stages: { perform: r1(r.to_perform), report: r1(r.to_report), release: r1(r.to_release) },
      amended: r.amended,
    })),
    open: open.map((o) => ({ name: o.name, open: o.open, overdue: o.overdue })),
  };
}

export const labTatCsv = (r) => [
  [
    'Code',
    'Test',
    'Section',
    'Target (min)',
    'Released',
    'Median (min)',
    '90th percentile (min)',
    'Within target %',
    'Order→collect',
    'Collect→receive',
    'Receive→result',
    'Result→verify',
    'Critical',
    'Amended',
  ],
  r.tests.map((t) => [
    t.code,
    t.name,
    t.section,
    t.targetMinutes,
    t.released,
    t.medianMinutes,
    t.p90Minutes,
    t.withinTargetPct,
    t.stages.collect,
    t.stages.receive,
    t.stages.result,
    t.stages.verify,
    t.critical,
    t.amended,
  ]),
];

export const imagingTatCsv = (r) => [
  [
    'Code',
    'Study',
    'Modality',
    'Target (min)',
    'Released',
    'Median (min)',
    '90th percentile (min)',
    'Within target %',
    'Order→performed',
    'Performed→reported',
    'Reported→released',
    'Amended',
  ],
  r.studies.map((s) => [
    s.code,
    s.name,
    s.modality,
    s.targetMinutes,
    s.released,
    s.medianMinutes,
    s.p90Minutes,
    s.withinTargetPct,
    s.stages.perform,
    s.stages.report,
    s.stages.release,
    s.amended,
  ]),
];
