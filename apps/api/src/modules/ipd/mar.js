import '../../lib/db-types.js';
// Medication administration record (MAR) for admitted patients.
//
// The day's doses come from the inpatient visit's prescriptions: each line's standard dose times
// (doseSlots) within its course. Nurses on the patient's ward chart each dose as given, held,
// refused, missed or not available (with a reason). PRN and STAT doses are charted when given.
// Entries are never edited; a wrong one is voided with a reason. The admitting clinician is told
// when a dose is not given.
import {
  DEFAULT_DOSE_TIMES,
  DOSE_GRACE_MINUTES,
  MAR_LABEL,
  doseSlots,
  isScheduled,
  nairobiDate,
  nairobiInstant,
  slotState,
  todayNairobi,
} from '@afyazuri/shared';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { recordAudit } from '../audit/service.js';
import { notify } from '../notifications/inbox.js';
import { assertClinicalAccess } from '../patients/access.js';
import { actorOf, facilityOf, wardFor } from './service.js';

const DAY_MS = 86_400_000;
const num = (v) => (v === null || v === undefined ? null : String(Number(v)));

async function admissionFor(db, auth, id) {
  const adm = await db('admissions')
    .where({ id, facility_id: facilityOf(auth) })
    .first();
  if (!adm) throw notFound('Admission');
  const patient = await db('patients').where({ id: adm.patient_id }).first('id', 'is_restricted');
  await assertClinicalAccess(db, auth, patient);
  return adm;
}

const linesQuery = (db, encounterId) =>
  db('prescription_items as pi')
    .join('prescriptions as p', 'p.id', 'pi.prescription_id')
    .join('items as i', 'i.id', 'pi.item_id')
    .leftJoin('drugs as d', 'd.item_id', 'i.id')
    .join('users as u', 'u.id', 'p.prescriber_id')
    .where('p.encounter_id', encounterId)
    .select(
      'pi.*',
      'p.rx_number',
      'p.created_at as start',
      'p.status as rx_status',
      'i.name as drug',
      'd.generic_name',
      'd.strength',
      'u.full_name as prescriber',
    );

/** When a line stops: cancelled lines at their stop time; a cancelled prescription with no time, at once. */
const stopOf = (l) => l.stopped_at ?? (l.status === 'cancelled' || l.rx_status === 'cancelled' ? l.start : null);

const toEntry = (e) => ({
  id: e.id,
  prescriptionItemId: e.prescription_item_id,
  scheduledFor: e.scheduled_for,
  status: e.status,
  label: MAR_LABEL[e.status],
  dose: e.dose_value ? `${num(e.dose_value)} ${e.dose_unit}` : null,
  route: e.route,
  givenAt: e.given_at,
  reason: e.reason,
  notes: e.notes,
  recordedBy: e.recorded_by_name,
  recordedAt: e.recorded_at,
  voided: e.voided_at ? { at: e.voided_at, by: e.voided_by_name, reason: e.void_reason } : null,
});

/**
 * One day of the MAR: every prescription line with its due doses and what was charted.
 * @param {{db: import('knex').Knex}} deps @param {any} auth @param {string} admissionId @param {string} [date]
 */
export async function getMar({ db }, auth, admissionId, date = todayNairobi()) {
  const adm = await admissionFor(db, auth, admissionId);
  const times = await getSetting(db, adm.facility_id, 'ipd.dose_times', DEFAULT_DOSE_TIMES);
  const from = nairobiInstant(date, 0);
  const to = new Date(from.getTime() + DAY_MS);
  const lines = await linesQuery(db, adm.encounter_id).orderBy('p.created_at');
  const entries = (
    await db('medication_administrations as m')
      .join('users as u', 'u.id', 'm.recorded_by')
      .leftJoin('users as v', 'v.id', 'm.voided_by')
      .where('m.admission_id', adm.id)
      .andWhere((w) =>
        w
          .whereBetween('m.scheduled_for', [from, to])
          .orWhere((x) =>
            x.whereNull('m.scheduled_for').andWhere('m.given_at', '>=', from).andWhere('m.given_at', '<', to),
          )
          .orWhere((x) =>
            x.whereNull('m.scheduled_for').andWhere('m.recorded_at', '>=', from).andWhere('m.recorded_at', '<', to),
          ),
      )
      .orderBy('m.recorded_at')
      .select('m.*', 'u.full_name as recorded_by_name', 'v.full_name as voided_by_name')
  ).filter((e) => !e.scheduled_for || new Date(e.scheduled_for) < to);
  const now = new Date();
  const out = lines
    .map((l) => {
      const mine = entries.filter((e) => e.prescription_item_id === l.id);
      const stoppedAt = stopOf(l);
      const slots = doseSlots(
        { frequency: l.frequency, start: l.start, durationDays: l.duration_days, stoppedAt },
        date,
        times,
      );
      const scheduled = slots.map((at) => {
        const charted = mine.filter((e) => e.scheduled_for && new Date(e.scheduled_for).getTime() === at.getTime());
        const live = charted.find((e) => !e.voided_at);
        return {
          dueAt: at,
          state: live ? live.status : slotState(at, now),
          entry: live ? toEntry(live) : null,
          voided: charted.filter((e) => e.voided_at).map(toEntry),
        };
      });
      const courseEnd = l.duration_days ? new Date(new Date(l.start).getTime() + l.duration_days * DAY_MS) : null;
      const activeToday =
        new Date(l.start) < to && (!stoppedAt || new Date(stoppedAt) > from) && (!courseEnd || courseEnd > from);
      return {
        prescriptionItemId: l.id,
        rxNumber: l.rx_number,
        drug: l.drug,
        generic: l.generic_name,
        strength: l.strength,
        dose: `${num(l.dose_value)} ${l.dose_unit}`,
        doseValue: num(l.dose_value),
        doseUnit: l.dose_unit,
        route: l.route,
        frequency: l.frequency,
        scheduled: isScheduled(l.frequency),
        instructions: l.instructions,
        prescriber: l.prescriber,
        start: l.start,
        courseEnd,
        stoppedAt,
        stopReason: l.cancel_reason,
        slots: scheduled,
        asNeeded: mine.filter((e) => !e.scheduled_for).map(toEntry),
        activeToday,
      };
    })
    .filter((l) => l.activeToday || l.slots.length || l.asNeeded.length);
  const all = out.flatMap((l) => l.slots);
  return {
    admissionId: adm.id,
    date,
    lines: out,
    summary: {
      due: all.filter((s) => s.state === 'due').length,
      overdue: all.filter((s) => s.state === 'overdue').length,
      given:
        all.filter((s) => s.state === 'given').length +
        out.reduce((n, l) => n + l.asNeeded.filter((e) => e.status === 'given' && !e.voided).length, 0),
      notGiven: all.filter((s) => ['held', 'refused', 'missed', 'not_available'].includes(s.state)).length,
    },
  };
}

/**
 * Chart a dose.
 * @param {{db: import('knex').Knex}} deps @param {any} auth @param {string} admissionId @param {any} input @param {any} meta
 */
export async function recordDose({ db }, auth, admissionId, input, meta) {
  if (input.clientId) {
    const existing = await db('medication_administrations')
      .where({ client_id: input.clientId, facility_id: facilityOf(auth), recorded_by: auth.userId })
      .first('id');
    if (existing) return entryById(db, existing.id);
  }
  const id = await db.transaction(async (trx) => {
    const adm = await admissionFor(trx, auth, admissionId);
    if (adm.status !== 'admitted') throw conflict('This patient is no longer admitted');
    await wardFor(trx, auth, adm.ward_id, 'ipd.mar.write');
    const line = await linesQuery(trx, adm.encounter_id).andWhere('pi.id', input.prescriptionItemId).first();
    if (!line) throw badRequest('That medicine is not prescribed in this admission');
    const now = new Date();
    const stoppedAt = stopOf(line);

    let scheduledFor = null;
    if (isScheduled(line.frequency)) {
      if (!input.scheduledFor) throw badRequest('Say which dose time this is');
      const due = new Date(input.scheduledFor);
      const times = await getSetting(trx, adm.facility_id, 'ipd.dose_times', DEFAULT_DOSE_TIMES);
      const slots = doseSlots(
        { frequency: line.frequency, start: line.start, durationDays: line.duration_days, stoppedAt },
        nairobiDate(due),
        times,
      );
      if (!slots.some((s) => s.getTime() === due.getTime()))
        throw new AppError(
          409,
          'NOT_A_DOSE_TIME',
          stoppedAt && due >= new Date(stoppedAt)
            ? 'This medicine was stopped'
            : 'No dose of this medicine is due then',
        );
      if (slotState(due, now) === 'upcoming')
        throw badRequest(`Chart a dose from ${DOSE_GRACE_MINUTES} minutes before it is due`);
      scheduledFor = due;
    } else {
      if (input.scheduledFor) throw badRequest('As-needed and one-off doses have no dose time');
      if (stoppedAt && new Date(stoppedAt) <= now)
        throw new AppError(409, 'NOT_A_DOSE_TIME', 'This medicine was stopped');
      if (line.frequency === 'STAT') {
        const given = await trx('medication_administrations')
          .where({ prescription_item_id: line.id, status: 'given' })
          .whereNull('voided_at')
          .first('id');
        if (given) throw new AppError(409, 'ALREADY_CHARTED', 'This one-off dose was already given');
      }
    }

    const given = input.status === 'given';
    const givenAt = given ? new Date(input.givenAt ?? now) : null;
    if (givenAt) {
      if (givenAt.getTime() > now.getTime() + 5 * 60_000) throw badRequest('The time given cannot be in the future');
      if (givenAt < new Date(line.start)) throw badRequest('The time given is before the medicine was prescribed');
    }
    let entry;
    try {
      [entry] = await trx('medication_administrations')
        .insert({
          facility_id: adm.facility_id,
          admission_id: adm.id,
          patient_id: adm.patient_id,
          prescription_item_id: line.id,
          scheduled_for: scheduledFor,
          status: input.status,
          dose_value: given ? (input.doseValue ?? line.dose_value) : null,
          dose_unit: given ? line.dose_unit : null,
          route: given ? line.route : null,
          given_at: givenAt,
          reason: input.reason ?? null,
          notes: input.notes ?? null,
          recorded_by: auth.userId,
          client_id: input.clientId ?? null,
        })
        .returning('*');
    } catch (err) {
      if (
        /** @type {any} */ (err).code === '23505' &&
        /mar_one_per_slot/.test(String(/** @type {any} */ (err).constraint))
      )
        throw new AppError(409, 'ALREADY_CHARTED', 'This dose is already charted; void that entry to change it');
      throw err;
    }
    await recordAudit(trx, actorOf(auth), meta, {
      action: 'create',
      entityType: 'medication_administration',
      entityId: entry.id,
      patientId: adm.patient_id,
      after: {
        drug: line.drug,
        status: entry.status,
        scheduledFor,
        givenAt,
        dose: entry.dose_value,
        reason: entry.reason,
      },
    });
    if (!given && adm.admitted_by !== auth.userId)
      await notify(trx, {
        userId: adm.admitted_by,
        facilityId: adm.facility_id,
        type: 'ipd.dose_not_given',
        severity: 'warning',
        title: `${line.drug}: dose ${MAR_LABEL[input.status].toLowerCase()}`,
        body: input.reason,
        link: `/ipd/admissions/${adm.id}`,
        patientId: adm.patient_id,
        dedupeKey: `mar:${entry.id}`,
      });
    return entry.id;
  });
  return entryById(db, id);
}

/** Void a charted dose (charted in error). The entry stays visible, struck through. */
export async function voidDose({ db }, auth, id, reason, meta) {
  await db.transaction(async (trx) => {
    const e = await trx('medication_administrations')
      .where({ id, facility_id: facilityOf(auth) })
      .forUpdate()
      .first();
    if (!e) throw notFound('Dose entry');
    if (e.voided_at) throw conflict('This entry is already voided');
    const adm = await admissionFor(trx, auth, e.admission_id);
    await wardFor(trx, auth, adm.ward_id, 'ipd.mar.write');
    await trx('medication_administrations')
      .where({ id })
      .update({ voided_at: trx.fn.now(), voided_by: auth.userId, void_reason: reason });
    await recordAudit(trx, actorOf(auth), meta, {
      action: 'update',
      entityType: 'medication_administration',
      entityId: id,
      patientId: e.patient_id,
      before: { status: e.status },
      after: { voided: true },
      reason,
    });
  });
  return entryById(db, id);
}

async function entryById(db, id) {
  const e = await db('medication_administrations as m')
    .join('users as u', 'u.id', 'm.recorded_by')
    .leftJoin('users as v', 'v.id', 'm.voided_by')
    .where('m.id', id)
    .first('m.*', 'u.full_name as recorded_by_name', 'v.full_name as voided_by_name');
  return toEntry(e);
}
