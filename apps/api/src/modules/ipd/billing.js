import '../../lib/db-types.js';
// Inpatient billing: daily bed, nursing and doctor charges, and deposit alerts.
//
// A patient is charged for a day when they are in a bed at that day's census time (the
// `ipd.census_hour` setting, Nairobi time, default 12:00 noon: someone admitted after noon is
// first charged the next day, and someone discharged before noon is not charged for that day).
// The bed-day is priced from the ward they were in at the census (each ward names its bed charge
// item); the nursing and doctor fees come from `ipd.daily_charges`. Days are recorded in
// ipd_daily_charges so a day is charged once, however often the job runs; a missed run is caught
// up on the next one.
//
// When the patient's share of the bill runs ahead of what they have paid by more than
// `ipd.deposit_alert_threshold` (KES), the cashiers and the admitting clinician are told, once a day.
import { fromCents, nairobiDate, nairobiInstant, toCents, todayNairobi } from '@afyazuri/shared';
import { notFound } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { postCharge } from '../billing/service.js';
import { notify, usersWith } from '../notifications/inbox.js';
import { assertServiceAccess } from '../patients/access.js';
import { facilityOf } from './service.js';

const DAY_MS = 86_400_000;
const money = (v) => fromCents(toCents(v ?? 0));
const DEFAULT_FEES = { nursing: 'NURS-DAY', doctor: 'DOC-DAY' };

/** The census hour for a facility (0–23), falling back to noon on a bad setting. */
async function censusHour(db, facilityId) {
  const h = Number(await getSetting(db, facilityId, 'ipd.census_hour', 12));
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 12;
}

/** Census days an admission is chargeable for, up to `now` (or the discharge time). */
export function chargeableDays(admittedAt, until, hour) {
  const days = [];
  const start = new Date(admittedAt).getTime();
  const end = new Date(until).getTime();
  for (let d = nairobiDate(admittedAt); ;) {
    const census = nairobiInstant(d, hour).getTime();
    if (census > end) break;
    if (census >= start) days.push(d);
    d = nairobiDate(new Date(census + DAY_MS));
  }
  return days;
}

/**
 * Post any daily charges an admission is owed, up to `until`. Runs inside the caller's
 * transaction (also used at discharge). Returns the number of lines posted.
 * @param {import('knex').Knex.Transaction} trx @param {any} adm @param {Date} until
 */
export async function chargeAdmissionDays(trx, adm, until) {
  const hour = await censusHour(trx, adm.facility_id);
  const days = chargeableDays(adm.admitted_at, until, hour);
  if (!days.length) return 0;
  const done = new Set(
    (
      await trx('ipd_daily_charges').where({ admission_id: adm.id }).select(trx.raw('charge_date::text AS d'), 'kind')
    ).map((r) => `${r.d}|${r.kind}`),
  );
  const fees = { ...DEFAULT_FEES, ...(await getSetting(trx, adm.facility_id, 'ipd.daily_charges', DEFAULT_FEES)) };
  const encounter = await trx('encounters').where({ id: adm.encounter_id }).first();
  const system = { userId: null, facilityId: adm.facility_id };
  let posted = 0;
  for (const day of days) {
    const census = nairobiInstant(day, hour);
    // The ward the patient was in at the census (bed moves are kept in bed_assignments).
    const at = await trx('bed_assignments')
      .where({ admission_id: adm.id })
      .andWhere('from_at', '<=', census)
      .andWhere((w) => w.whereNull('to_at').orWhere('to_at', '>', census))
      .first('ward_id');
    const ward = await trx('wards')
      .where({ id: at?.ward_id ?? adm.ward_id })
      .first();
    const lines = [
      ['bed', ward.bed_charge_item_id ? { chargeItemId: ward.bed_charge_item_id } : null, `Bed-day, ${ward.name}`],
      ['nursing', fees.nursing ? { chargeCode: fees.nursing } : null, 'Nursing care'],
      ['doctor', fees.doctor ? { chargeCode: fees.doctor } : null, 'Doctor review'],
    ];
    for (const [kind, item, label] of lines) {
      if (!item || done.has(`${day}|${kind}`)) continue;
      const exists = item.chargeItemId
        ? await trx('charge_items').where({ id: item.chargeItemId, active: true }).first('id', 'name')
        : await trx('charge_items')
            .where({ code: item.chargeCode, facility_id: adm.facility_id, active: true })
            .first('id', 'name');
      if (!exists) continue; // not set up at this facility
      const [row] = await trx('ipd_daily_charges')
        .insert({ facility_id: adm.facility_id, admission_id: adm.id, charge_date: day, kind, ward_id: ward.id })
        .onConflict(['admission_id', 'charge_date', 'kind'])
        .ignore()
        .returning('id');
      if (!row) continue; // another run got there first
      const line = await postCharge(trx, system, {
        encounter,
        chargeItemId: exists.id,
        sourceType: 'ipd_day',
        sourceId: row.id,
        description: `${label}, ${day}`,
        departmentId: ward.department_id,
      });
      await trx('ipd_daily_charges').where({ id: row.id }).update({ bill_item_id: line.id });
      posted += 1;
    }
  }
  return posted;
}

/** Tell cashiers and the admitting clinician when the bill runs ahead of the deposit. */
async function depositAlert(trx, adm) {
  const bill = await trx('bills').where({ encounter_id: adm.encounter_id }).whereNot('status', 'cancelled').first();
  if (!bill) return false;
  const threshold = toCents(String(await getSetting(trx, adm.facility_id, 'ipd.deposit_alert_threshold', '0.00')));
  if (toCents(bill.balance) <= threshold) return false;
  const p = await trx('patients').where({ id: adm.patient_id }).first('first_name', 'last_name', 'is_restricted');
  const who = p.is_restricted ? 'a restricted patient' : `${p.first_name} ${p.last_name}`;
  const today = todayNairobi();
  const users = new Set([...(await usersWith(trx, adm.facility_id, 'billing.payment.receive')), adm.admitted_by]);
  for (const userId of users)
    await notify(trx, {
      userId,
      facilityId: adm.facility_id,
      type: 'ipd.deposit_exceeded',
      severity: 'warning',
      title: `Bill ahead of deposit: ${who} (${adm.admission_number})`,
      body: `Owes ${money(bill.balance)} beyond what has been paid (${money(bill.paid_amount)}).`,
      link: `/ipd/admissions/${adm.id}`,
      patientId: adm.patient_id,
      dedupeKey: `deposit:${adm.id}:${today}`,
    });
  return true;
}

/**
 * The scheduled job: post owed daily charges for every admitted patient and raise deposit
 * alerts. Each admission is its own transaction, so one failure does not hold up the rest.
 * @param {{db: import('knex').Knex, logger?: any}} deps @param {Date} [now]
 */
export async function runDailyCharges({ db, logger }, now = new Date()) {
  const ids = await db('admissions').where({ status: 'admitted' }).pluck('id');
  let posted = 0;
  let alerts = 0;
  for (const id of ids) {
    try {
      await db.transaction(async (trx) => {
        const adm = await trx('admissions').where({ id }).forUpdate().first();
        if (adm.status !== 'admitted') return;
        posted += await chargeAdmissionDays(trx, adm, now);
        if (await depositAlert(trx, adm)) alerts += 1;
      });
    } catch (err) {
      logger?.error({ err, admissionId: id }, 'ipd.daily_charges failed for an admission');
    }
  }
  return { admissions: ids.length, posted, alerts };
}

/**
 * Money side of an admission: the running bill, deposits, and the days charged.
 * Needs billing.read or the ward (ipd.read) view of the patient.
 */
export async function admissionBilling({ db }, auth, admissionId) {
  const adm = await db('admissions')
    .where({ id: admissionId, facility_id: facilityOf(auth) })
    .first();
  if (!adm) throw notFound('Admission');
  const patient = await db('patients').where({ id: adm.patient_id }).first('id', 'is_restricted');
  await assertServiceAccess(db, auth, patient, 'billing.read');
  const bill = await db('bills').where({ encounter_id: adm.encounter_id }).whereNot('status', 'cancelled').first();
  const deposits = bill
    ? await db('payments')
        .where({ bill_id: bill.id, status: 'completed', is_deposit: true })
        .sum({ s: 'amount' })
        .first()
    : null;
  const days = await db('ipd_daily_charges as c')
    .join('wards as w', 'w.id', 'c.ward_id')
    .leftJoin('bill_items as i', 'i.id', 'c.bill_item_id')
    .where('c.admission_id', adm.id)
    .orderBy(['c.charge_date', 'c.kind'])
    .select(
      db.raw('c.charge_date::text AS charge_date'),
      'c.kind',
      'w.name as ward',
      'i.total_amount',
      'i.status as line_status',
    );
  const threshold = toCents(String(await getSetting(db, adm.facility_id, 'ipd.deposit_alert_threshold', '0.00')));
  return {
    admissionId: adm.id,
    bill: bill
      ? {
          id: bill.id,
          billNumber: bill.bill_number,
          status: bill.status,
          total: money(bill.total_amount),
          payerAmount: money(bill.payer_amount),
          patientAmount: money(bill.patient_amount),
          paid: money(bill.paid_amount),
          deposits: money(deposits?.s ?? 0),
          balance: money(bill.balance),
          credit: toCents(bill.balance) < 0 ? fromCents(-toCents(bill.balance)) : '0.00',
          aheadOfDeposit: toCents(bill.balance) > threshold,
        }
      : null,
    days: days.map((d) => ({
      date: d.charge_date,
      kind: d.kind,
      ward: d.ward,
      amount: d.total_amount ? money(d.total_amount) : null,
      voided: d.line_status === 'voided',
    })),
  };
}
