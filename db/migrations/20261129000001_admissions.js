// Inpatient admissions and bed management.
//
// An admission is an inpatient (ipd) visit with a ward and bed. Bed assignments keep the full
// history (admission, every transfer, discharge); at most one open assignment per bed and per
// admission, and at most one active admission per patient, enforced by the database.
import { AUDIT_COLS, touch } from '../helpers.js';

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.raw(`
    -- What a day in a bed on this ward is billed as (daily charges arrive with inpatient billing).
    ALTER TABLE wards ADD COLUMN bed_charge_item_id uuid;
    ALTER TABLE wards ADD CONSTRAINT wards_bed_charge FOREIGN KEY (facility_id, bed_charge_item_id)
      REFERENCES charge_items(facility_id, id);

    -- A reserved bed is held for one patient until a time.
    ALTER TABLE beds
      ADD COLUMN reserved_for   uuid REFERENCES patients(id),
      ADD COLUMN reserved_until timestamptz,
      ADD COLUMN status_note    text,
      ADD CONSTRAINT beds_reserved_shape CHECK (status <> 'reserved' OR (reserved_for IS NOT NULL AND reserved_until IS NOT NULL));

    CREATE TABLE admissions (
      id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      facility_id          uuid NOT NULL REFERENCES facilities(id),
      admission_number     text NOT NULL,
      encounter_id         uuid NOT NULL UNIQUE REFERENCES encounters(id),
      patient_id           uuid NOT NULL,
      source_encounter_id  uuid REFERENCES encounters(id),
      admitted_by          uuid NOT NULL REFERENCES users(id),
      admitted_at          timestamptz NOT NULL DEFAULT now(),
      admitting_diagnosis  text NOT NULL CHECK (length(trim(admitting_diagnosis)) >= 3),
      admitting_icd_code   text,
      reason               text,
      ward_id              uuid NOT NULL,
      bed_id               uuid REFERENCES beds(id),
      status               text NOT NULL DEFAULT 'admitted' CHECK (status IN ('admitted', 'discharged', 'cancelled')),
      expected_discharge   date,
      discharged_at        timestamptz,
      discharged_by        uuid REFERENCES users(id),
      client_id            uuid UNIQUE,
      ${AUDIT_COLS},
      UNIQUE (facility_id, admission_number),
      FOREIGN KEY (facility_id, patient_id) REFERENCES patients(facility_id, id),
      FOREIGN KEY (facility_id, ward_id) REFERENCES wards(facility_id, id)
    );
    CREATE UNIQUE INDEX admissions_one_active ON admissions (patient_id) WHERE status = 'admitted';
    CREATE INDEX admissions_ward ON admissions (ward_id) WHERE status = 'admitted';

    CREATE TABLE bed_assignments (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      admission_id uuid NOT NULL REFERENCES admissions(id),
      bed_id       uuid NOT NULL REFERENCES beds(id),
      ward_id      uuid NOT NULL REFERENCES wards(id),
      from_at      timestamptz NOT NULL DEFAULT now(),
      to_at        timestamptz,
      reason       text,
      moved_by     uuid NOT NULL REFERENCES users(id),
      CHECK (to_at IS NULL OR to_at >= from_at)
    );
    CREATE UNIQUE INDEX bed_assignments_bed_open ON bed_assignments (bed_id) WHERE to_at IS NULL;
    CREATE UNIQUE INDEX bed_assignments_admission_open ON bed_assignments (admission_id) WHERE to_at IS NULL;
    CREATE INDEX bed_assignments_admission ON bed_assignments (admission_id, from_at);
  `);
  await touch(knex, 'admissions');
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.raw(`
    DROP TABLE IF EXISTS bed_assignments, admissions CASCADE;
    ALTER TABLE beds DROP CONSTRAINT IF EXISTS beds_reserved_shape,
      DROP COLUMN IF EXISTS status_note, DROP COLUMN IF EXISTS reserved_until, DROP COLUMN IF EXISTS reserved_for;
    ALTER TABLE wards DROP CONSTRAINT IF EXISTS wards_bed_charge, DROP COLUMN IF EXISTS bed_charge_item_id;
  `);
}
