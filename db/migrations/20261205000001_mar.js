// Medication administration record (MAR) for admitted patients.
//
// Each row records what happened to one dose of a prescription line: given, held, refused,
// missed or not available (anything but "given" needs a reason). Scheduled doses are tied to
// their due time, and a due time can be charted once (until that entry is voided). Rows are
// never edited or deleted: a wrong entry is voided with a reason and charted again.
import { touch } from '../helpers.js';

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.raw(`
    -- When a prescription line was stopped (cancelled), so the MAR stops scheduling it.
    ALTER TABLE prescription_items ADD COLUMN stopped_at timestamptz;
    UPDATE prescription_items SET stopped_at = now() WHERE cancel_reason IS NOT NULL;

    CREATE TABLE medication_administrations (
      id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      facility_id          uuid NOT NULL REFERENCES facilities(id),
      admission_id         uuid NOT NULL REFERENCES admissions(id),
      patient_id           uuid NOT NULL REFERENCES patients(id),
      prescription_item_id uuid NOT NULL REFERENCES prescription_items(id),
      scheduled_for        timestamptz,
      status               text NOT NULL CHECK (status IN ('given', 'held', 'refused', 'missed', 'not_available')),
      dose_value           numeric(12,3) CHECK (dose_value > 0),
      dose_unit            text,
      route                text,
      given_at             timestamptz,
      reason               text,
      notes                text,
      recorded_by          uuid NOT NULL REFERENCES users(id),
      recorded_at          timestamptz NOT NULL DEFAULT now(),
      voided_at            timestamptz,
      voided_by            uuid REFERENCES users(id),
      void_reason          text,
      client_id            uuid UNIQUE,
      created_at           timestamptz NOT NULL DEFAULT now(),
      updated_at           timestamptz NOT NULL DEFAULT now(),
      CHECK (status <> 'given' OR (given_at IS NOT NULL AND dose_value IS NOT NULL)),
      CHECK (status = 'given' OR length(trim(coalesce(reason, ''))) >= 3),
      CHECK ((voided_at IS NULL) = (void_reason IS NULL))
    );
    CREATE UNIQUE INDEX mar_one_per_slot ON medication_administrations (prescription_item_id, scheduled_for)
      WHERE scheduled_for IS NOT NULL AND voided_at IS NULL;
    CREATE INDEX mar_admission ON medication_administrations (admission_id, scheduled_for);

    -- Only voiding is allowed after the fact; nothing is deleted.
    CREATE OR REPLACE FUNCTION mar_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'medication administrations cannot be deleted' USING ERRCODE = 'insufficient_privilege';
      END IF;
      -- Moving entries to the surviving record when two patient records are merged.
      IF (to_jsonb(NEW) - ARRAY['patient_id','updated_at']) = (to_jsonb(OLD) - ARRAY['patient_id','updated_at']) THEN
        RETURN NEW;
      END IF;
      IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
         OR (to_jsonb(NEW) - ARRAY['voided_at','voided_by','void_reason','updated_at'])
            IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['voided_at','voided_by','void_reason','updated_at']) THEN
        RAISE EXCEPTION 'medication administration % can only be voided', OLD.id USING ERRCODE = 'insufficient_privilege';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER trg_mar_append_only BEFORE UPDATE OR DELETE ON medication_administrations
      FOR EACH ROW EXECUTE FUNCTION mar_append_only();
  `);
  await touch(knex, 'medication_administrations');
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.raw(`
    DROP TABLE IF EXISTS medication_administrations CASCADE;
    DROP FUNCTION IF EXISTS mar_append_only();
    ALTER TABLE prescription_items DROP COLUMN IF EXISTS stopped_at;
  `);
}
