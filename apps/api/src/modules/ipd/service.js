import '../../lib/db-types.js';
// Inpatient admissions, transfers and the bed board.
//
// Admitting creates an inpatient visit (billed at exit by default), closes the outpatient or
// emergency visit it came from, and puts the patient in a bed. Every bed move is kept in
// bed_assignments. Beds a patient leaves go to "cleaning" until a nurse marks them available.
// Ward actions are checked against the ward's department (a medical-ward nurse cannot run the
// maternity ward), and wards for one sex only take patients of that sex.
import { ageParts, hasPermission } from '@afyazuri/shared';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { nextDocNumber } from '../../lib/sequences.js';
import { getSetting } from '../../lib/settings.js';
import { recordAudit } from '../audit/service.js';
import { onEncounterOpened } from '../billing/service.js';
import { closeWithin } from '../opd/service.js';
import { assertClinicalAccess } from '../patients/access.js';

/**
 * @typedef {import('../../middleware/auth.js').AuthContext} AuthContext
 * @typedef {{ip?: string|null, userAgent?: string|null, requestId?: string|null}} Meta
 * @typedef {{db: import('knex').Knex, bus: import('../../lib/events.js').EventBus}} Deps
 */

export const actorOf = (a) => ({ userId: a.userId, username: a.username, roles: a.roles, facilityId: a.facilityId });
export const facilityOf = (auth) => {
  if (!auth.facilityId) throw badRequest('Select a facility first');
  return auth.facilityId;
};
const fullName = (p) => [p.first_name, p.middle_name, p.last_name].filter(Boolean).join(' ');
const daysSince = (t) => Math.max(1, Math.ceil((Date.now() - new Date(t).getTime()) / 86_400_000));

/** A ward of this facility, checking the user holds `perm` for its department. */
export async function wardFor(db, auth, wardId, perm) {
  const ward = await db('wards')
    .where({ id: wardId, facility_id: facilityOf(auth) })
    .first();
  if (!ward) throw notFound('Ward');
  if (!ward.active) throw conflict(`${ward.name} is closed`);
  if (!hasPermission(auth.grants, perm, { facilityId: ward.facility_id, departmentId: ward.department_id }))
    throw forbidden(`You cannot do that on ${ward.name}`, { required: [perm] });
  return ward;
}

/** Lock a bed and check a patient may go into it now. */
async function takeBed(trx, ward, bedId, patient) {
  const bed = await trx('beds').where({ id: bedId, ward_id: ward.id }).forUpdate().first();
  if (!bed || !bed.active) throw badRequest('That bed is not on this ward');
  const reservedForThem = bed.status === 'reserved' && bed.reserved_for === patient.id;
  const expiredHold = bed.status === 'reserved' && new Date(bed.reserved_until) < new Date();
  if (!(bed.status === 'available' || reservedForThem || expiredHold))
    throw new AppError(409, 'BED_UNAVAILABLE', `Bed ${bed.label} is ${bed.status.replace('_', ' ')}`, {
      status: bed.status,
    });
  if (ward.gender !== 'mixed' && patient.sex !== ward.gender)
    throw new AppError(409, 'WARD_GENDER', `${ward.name} is for ${ward.gender} patients`);
  return bed;
}

/**
 * Admit a patient to a ward and bed.
 * @param {Deps} deps @param {AuthContext} auth @param {any} input @param {Meta} meta
 */
export async function admit(deps, auth, input, meta) {
  const { db, bus } = deps;
  if (input.clientId) {
    const existing = await db('admissions').where({ client_id: input.clientId }).first('id');
    if (existing) return getAdmission(deps, auth, existing.id);
  }
  const id = await db.transaction(async (trx) => {
    const f = facilityOf(auth);
    const patient = await trx('patients')
      .where({ id: input.patientId, facility_id: f })
      .whereNull('deleted_at')
      .forUpdate()
      .first();
    if (!patient) throw notFound('Patient');
    if (patient.merged_into_id) throw conflict('This record was merged into another patient record');
    if (patient.deceased_at) throw conflict('This patient is recorded as deceased');
    await assertClinicalAccess(trx, auth, patient);
    const active = await trx('admissions')
      .where({ patient_id: patient.id, status: 'admitted' })
      .first('id', 'admission_number');
    if (active)
      throw new AppError(409, 'ALREADY_ADMITTED', `Already admitted (${active.admission_number})`, {
        admissionId: active.id,
      });

    const ward = await wardFor(trx, auth, input.wardId, 'ipd.admit');
    const bed = await takeBed(trx, ward, input.bedId, patient);

    let source = null;
    let schemeId = input.patientPayerSchemeId ?? null;
    if (input.sourceEncounterId) {
      source = await trx('encounters')
        .where({ id: input.sourceEncounterId, patient_id: patient.id, facility_id: f })
        .forUpdate()
        .first();
      if (!source) throw badRequest('That visit is not this patient’s');
      if (source.status !== 'open' || !['opd', 'emergency'].includes(source.type))
        throw conflict('Admit from an open outpatient or emergency visit');
      schemeId = source.patient_payer_scheme_id;
    } else if (schemeId) {
      const link = await trx('patient_payer_schemes').where({ id: schemeId, patient_id: patient.id }).first('id');
      if (!link) throw badRequest('That payer scheme is not this patient’s');
    }

    const [encounter] = await trx('encounters')
      .insert({
        facility_id: f,
        patient_id: patient.id,
        type: 'ipd',
        status: 'open',
        department_id: ward.department_id,
        patient_payer_scheme_id: schemeId,
        billing_mode: await getSetting(trx, f, 'ipd.billing_mode', 'bill_at_exit'),
        attending_user_id: auth.userId,
        created_by: auth.userId,
        updated_by: auth.userId,
      })
      .returning('*');
    if (source) await closeWithin(trx, auth, source, 'Admitted', meta);
    await onEncounterOpened(trx, auth, encounter); // inpatient bill, admission fee

    const [adm] = await trx('admissions')
      .insert({
        facility_id: f,
        admission_number: await nextDocNumber(trx, f, 'ADM'),
        encounter_id: encounter.id,
        patient_id: patient.id,
        source_encounter_id: source?.id ?? null,
        admitted_by: auth.userId,
        admitting_diagnosis: input.admittingDiagnosis,
        admitting_icd_code: input.icdCode ?? null,
        reason: input.reason ?? null,
        ward_id: ward.id,
        bed_id: bed.id,
        expected_discharge: input.expectedDischarge ?? null,
        client_id: input.clientId ?? null,
        created_by: auth.userId,
        updated_by: auth.userId,
      })
      .returning('*');
    await trx('bed_assignments').insert({
      admission_id: adm.id,
      bed_id: bed.id,
      ward_id: ward.id,
      moved_by: auth.userId,
      reason: 'Admitted',
    });
    await trx('beds').where({ id: bed.id }).update({
      status: 'occupied',
      reserved_for: null,
      reserved_until: null,
      status_note: null,
      updated_by: auth.userId,
    });
    await recordAudit(trx, actorOf(auth), meta, {
      action: 'create',
      entityType: 'admission',
      entityId: adm.id,
      patientId: patient.id,
      after: { ...adm, ward: ward.code, bed: bed.label },
    });
    await bus.publish(trx, {
      type: 'ipd.admitted',
      aggregateType: 'admission',
      aggregateId: adm.id,
      facilityId: f,
      payload: { encounterId: encounter.id, wardId: ward.id, bedId: bed.id },
    });
    return adm.id;
  });
  return getAdmission(deps, auth, id);
}

/**
 * Move a patient to another bed (on this ward or another). The bed left goes to cleaning.
 * @param {Deps} deps @param {AuthContext} auth @param {string} id @param {{bedId: string, reason: string}} input @param {Meta} meta
 */
export async function transfer(deps, auth, id, input, meta) {
  await deps.db.transaction(async (trx) => {
    const adm = await trx('admissions')
      .where({ id, facility_id: facilityOf(auth) })
      .forUpdate()
      .first();
    if (!adm) throw notFound('Admission');
    if (adm.status !== 'admitted') throw conflict('This patient is no longer admitted');
    const patient = await trx('patients').where({ id: adm.patient_id }).first();
    await assertClinicalAccess(trx, auth, patient);
    const target = await trx('beds').where({ id: input.bedId, facility_id: adm.facility_id }).first('ward_id');
    if (!target) throw badRequest('That bed is not at this facility');
    if (input.bedId === adm.bed_id) throw badRequest('The patient is already in that bed');
    await wardFor(trx, auth, adm.ward_id, 'ipd.transfer'); // allowed to move them off this ward
    const ward = await wardFor(trx, auth, target.ward_id, 'ipd.transfer'); // and onto that one
    const bed = await takeBed(trx, ward, input.bedId, patient);
    await trx('bed_assignments').where({ admission_id: id }).whereNull('to_at').update({ to_at: trx.fn.now() });
    await trx('beds').where({ id: adm.bed_id }).update({ status: 'cleaning', updated_by: auth.userId });
    await trx('bed_assignments').insert({
      admission_id: id,
      bed_id: bed.id,
      ward_id: ward.id,
      moved_by: auth.userId,
      reason: input.reason,
    });
    await trx('beds').where({ id: bed.id }).update({
      status: 'occupied',
      reserved_for: null,
      reserved_until: null,
      status_note: null,
      updated_by: auth.userId,
    });
    const [after] = await trx('admissions')
      .where({ id })
      .update({ ward_id: ward.id, bed_id: bed.id, updated_by: auth.userId })
      .returning('*');
    if (ward.department_id)
      await trx('encounters').where({ id: adm.encounter_id }).update({ department_id: ward.department_id });
    await recordAudit(trx, actorOf(auth), meta, {
      action: 'update',
      entityType: 'admission',
      entityId: id,
      patientId: adm.patient_id,
      before: { wardId: adm.ward_id, bedId: adm.bed_id },
      after: { wardId: after.ward_id, bedId: after.bed_id },
      reason: input.reason,
    });
  });
  return getAdmission(deps, auth, id);
}

/**
 * Change a bed's status: available (after cleaning), cleaning, out of service (with a reason),
 * or reserved for a patient until a time. Occupied beds change only by transfer or discharge.
 */
export async function setBedStatus({ db }, auth, bedId, input, meta) {
  return db.transaction(async (trx) => {
    const bed = await trx('beds')
      .where({ id: bedId, facility_id: facilityOf(auth) })
      .forUpdate()
      .first();
    if (!bed) throw notFound('Bed');
    await wardFor(trx, auth, bed.ward_id, 'ipd.beds.manage');
    if (bed.status === 'occupied') throw conflict('An occupied bed changes only when its patient moves or goes home');
    if (input.status === 'reserved') {
      const p = await trx('patients')
        .where({ facility_id: bed.facility_id })
        .whereNull('deleted_at')
        .andWhere((w) => (input.patientId ? w.where('id', input.patientId) : w.where('mrn', input.mrn)))
        .first('id');
      if (!p) throw badRequest('No patient with that record number at this facility');
      input = { ...input, patientId: p.id };
      if (new Date(input.until) <= new Date()) throw badRequest('Reserve until a time in the future');
    }
    const [after] = await trx('beds')
      .where({ id: bedId })
      .update({
        status: input.status,
        reserved_for: input.status === 'reserved' ? input.patientId : null,
        reserved_until: input.status === 'reserved' ? input.until : null,
        status_note: input.note ?? null,
        updated_by: auth.userId,
      })
      .returning('*');
    await recordAudit(trx, actorOf(auth), meta, {
      action: 'update',
      entityType: 'bed',
      entityId: bedId,
      before: { status: bed.status },
      after: { status: after.status, note: after.status_note },
    });
    return { id: after.id, label: after.label, status: after.status };
  });
}

/** Holds that have run out become available again (run by a job; harmless to repeat). */
export async function releaseExpiredReservations(db) {
  return db('beds')
    .where({ status: 'reserved' })
    .andWhere('reserved_until', '<', db.fn.now())
    .update({ status: 'available', reserved_for: null, reserved_until: null, status_note: 'Reservation expired' });
}

/**
 * Live bed board: every ward with its beds, who is in each, and counts by status.
 * Restricted patients are shown without their name.
 */
export async function bedBoard({ db }, auth, q = {}) {
  const f = facilityOf(auth);
  const wards = await db('wards as w')
    .leftJoin('departments as d', 'd.id', 'w.department_id')
    .where({ 'w.facility_id': f, 'w.active': true })
    .modify((x) => q.wardId && x.andWhere('w.id', q.wardId))
    .orderBy('w.name')
    .select('w.*', 'd.name as department');
  const beds = await db('beds as b')
    .leftJoin('admissions as a', function () {
      this.on('a.bed_id', 'b.id').andOnVal('a.status', 'admitted');
    })
    .leftJoin('patients as p', 'p.id', 'a.patient_id')
    .leftJoin('patients as rp', 'rp.id', 'b.reserved_for')
    .whereIn(
      'b.ward_id',
      wards.map((w) => w.id),
    )
    .andWhere('b.active', true)
    .orderBy('b.label')
    .select(
      'b.*',
      'a.id as admission_id',
      'a.admitted_at',
      'a.admitting_diagnosis',
      'p.first_name',
      'p.middle_name',
      'p.last_name',
      'p.mrn',
      'p.sex',
      'p.date_of_birth',
      'p.is_restricted',
      'rp.first_name as r_first',
      'rp.last_name as r_last',
      'rp.mrn as r_mrn',
    );
  const STATUSES = ['available', 'occupied', 'reserved', 'cleaning', 'out_of_service'];
  return wards.map((w) => {
    const list = beds.filter((b) => b.ward_id === w.id);
    return {
      id: w.id,
      code: w.code,
      name: w.name,
      gender: w.gender,
      department: w.department,
      counts: Object.fromEntries(STATUSES.map((s) => [s, list.filter((b) => b.status === s).length])),
      beds: list.map((b) => ({
        id: b.id,
        label: b.label,
        status: b.status,
        note: b.status_note,
        occupant: b.admission_id
          ? {
              admissionId: b.admission_id,
              name: b.is_restricted ? 'Restricted patient' : fullName(b),
              mrn: b.mrn,
              sex: b.sex,
              age: ageParts(b.date_of_birth).years,
              diagnosis: b.is_restricted ? null : b.admitting_diagnosis,
              days: daysSince(b.admitted_at),
            }
          : null,
        reservedFor:
          b.status === 'reserved' ? { name: `${b.r_first} ${b.r_last}`, mrn: b.r_mrn, until: b.reserved_until } : null,
      })),
    };
  });
}

/** @param {Deps} deps @param {AuthContext} auth @param {string} id */
export async function getAdmission({ db }, auth, id) {
  const a = await db('admissions as a')
    .join('patients as p', 'p.id', 'a.patient_id')
    .join('wards as w', 'w.id', 'a.ward_id')
    .leftJoin('beds as b', 'b.id', 'a.bed_id')
    .join('users as u', 'u.id', 'a.admitted_by')
    .where({ 'a.id': id, 'a.facility_id': facilityOf(auth) })
    .first(
      'a.*',
      'p.first_name',
      'p.middle_name',
      'p.last_name',
      'p.mrn',
      'p.sex',
      'p.date_of_birth',
      'p.is_restricted',
      'w.name as ward',
      'w.code as ward_code',
      'b.label as bed',
      'u.full_name as admitted_by_name',
    );
  if (!a) throw notFound('Admission');
  await assertClinicalAccess(db, auth, { id: a.patient_id, is_restricted: a.is_restricted });
  const moves = await db('bed_assignments as m')
    .join('beds as b', 'b.id', 'm.bed_id')
    .join('wards as w', 'w.id', 'm.ward_id')
    .join('users as u', 'u.id', 'm.moved_by')
    .where('m.admission_id', id)
    .orderBy('m.from_at')
    .select('m.*', 'b.label', 'w.name as ward', 'u.full_name as by');
  const age = ageParts(a.date_of_birth);
  return {
    id: a.id,
    admissionNumber: a.admission_number,
    encounterId: a.encounter_id,
    sourceEncounterId: a.source_encounter_id,
    status: a.status,
    patient: {
      id: a.patient_id,
      name: fullName(a),
      mrn: a.mrn,
      sex: a.sex,
      age: age.years >= 2 ? `${age.years} y` : `${age.years * 12 + age.months} m`,
    },
    ward: { id: a.ward_id, name: a.ward, code: a.ward_code },
    bed: a.bed_id ? { id: a.bed_id, label: a.bed } : null,
    admittedAt: a.admitted_at,
    admittedBy: a.admitted_by_name,
    admittingDiagnosis: a.admitting_diagnosis,
    icdCode: a.admitting_icd_code,
    reason: a.reason,
    expectedDischarge: a.expected_discharge,
    dischargedAt: a.discharged_at,
    lengthOfStayDays: daysSince(a.admitted_at),
    bedHistory: moves.map((m) => ({
      ward: m.ward,
      bed: m.label,
      from: m.from_at,
      to: m.to_at,
      reason: m.reason,
      by: m.by,
    })),
  };
}

/** Current (or past) admissions, optionally on one ward. */
export async function listAdmissions({ db }, auth, q) {
  const rows = await db('admissions as a')
    .join('patients as p', 'p.id', 'a.patient_id')
    .join('wards as w', 'w.id', 'a.ward_id')
    .leftJoin('beds as b', 'b.id', 'a.bed_id')
    .where({ 'a.facility_id': facilityOf(auth), 'a.status': q.status })
    .modify((x) => {
      if (q.wardId) x.andWhere('a.ward_id', q.wardId);
      if (q.q) {
        const like = `%${q.q.toLowerCase()}%`;
        x.andWhere((w) =>
          w
            .whereRaw('lower(p.mrn) LIKE ?', [like])
            .orWhereRaw('p.search_name LIKE ?', [like])
            .orWhereRaw('lower(a.admission_number) LIKE ?', [like]),
        );
      }
    })
    .orderBy('a.admitted_at', q.status === 'admitted' ? 'asc' : 'desc')
    .limit(300)
    .select(
      'a.id',
      'a.admission_number',
      'a.encounter_id',
      'a.admitted_at',
      'a.discharged_at',
      'a.admitting_diagnosis',
      'a.expected_discharge',
      'p.first_name',
      'p.middle_name',
      'p.last_name',
      'p.mrn',
      'p.is_restricted',
      'w.name as ward',
      'b.label as bed',
    );
  return rows.map((r) => ({
    id: r.id,
    admissionNumber: r.admission_number,
    encounterId: r.encounter_id,
    patient: r.is_restricted ? 'Restricted patient' : fullName(r),
    mrn: r.mrn,
    ward: r.ward,
    bed: r.bed,
    diagnosis: r.is_restricted ? null : r.admitting_diagnosis,
    admittedAt: r.admitted_at,
    dischargedAt: r.discharged_at,
    expectedDischarge: r.expected_discharge,
    days: daysSince(r.admitted_at),
  }));
}
