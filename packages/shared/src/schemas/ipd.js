import { z } from 'zod';

const text = (max) => z.string().trim().max(max);
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((v) => new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Not a real date');

export const admitBody = z.object({
  patientId: z.string().uuid(),
  /** The outpatient or emergency visit the patient is admitted from (it is closed). */
  sourceEncounterId: z.string().uuid().optional().nullable(),
  wardId: z.string().uuid(),
  bedId: z.string().uuid(),
  admittingDiagnosis: text(300).min(3, 'Give the admitting diagnosis'),
  icdCode: text(20).optional().nullable(),
  reason: text(1000).optional().nullable(),
  expectedDischarge: ymd.optional().nullable(),
  /** For a direct admission: the payer scheme to bill (cash when left out). */
  patientPayerSchemeId: z.string().uuid().optional().nullable(),
  clientId: z.string().uuid().optional(),
});

export const transferBody = z.object({ bedId: z.string().uuid(), reason: text(300).min(3, 'Why the move?') });

export const bedStateBody = z
  .object({
    status: z.enum(['available', 'cleaning', 'out_of_service', 'reserved']),
    patientId: z.string().uuid().optional().nullable(),
    /** Or the patient's MRN, for staff who reserve from the ward without searching records. */
    mrn: text(30).optional().nullable(),
    until: z.string().datetime({ offset: true }).optional().nullable(),
    note: text(200).optional().nullable(),
  })
  .refine((v) => v.status !== 'reserved' || ((v.patientId || v.mrn) && v.until), {
    path: ['patientId'],
    message: 'Reserve for a patient, until a time',
  })
  .refine((v) => v.status !== 'out_of_service' || (v.note ?? '').length >= 3, {
    path: ['note'],
    message: 'Say why the bed is out of service',
  });

export const admissionsQuery = z.object({
  wardId: z.string().uuid().optional(),
  status: z.enum(['admitted', 'discharged']).default('admitted'),
  q: text(60).optional(),
});

export const marQuery = z.object({ date: ymd.optional() });

export const marBody = z
  .object({
    prescriptionItemId: z.string().uuid(),
    /** The due time of a scheduled dose (left out for as-needed and one-off doses). */
    scheduledFor: z.string().datetime({ offset: true }).optional().nullable(),
    status: z.enum(['given', 'held', 'refused', 'missed', 'not_available']),
    doseValue: z.coerce.number().positive().max(100000).optional(),
    givenAt: z.string().datetime({ offset: true }).optional().nullable(),
    reason: text(300).optional().nullable(),
    notes: text(500).optional().nullable(),
    clientId: z.string().uuid().optional(),
  })
  .refine((v) => v.status === 'given' || (v.reason ?? '').length >= 3, {
    path: ['reason'],
    message: 'Say why the dose was not given',
  });

export const voidBody = z.object({ reason: text(300).min(5, 'Say why this entry is wrong') });
