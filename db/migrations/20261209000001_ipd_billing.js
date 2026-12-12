// Inpatient billing: daily charges and deposits.
//
// Each day an admitted patient is in a bed at the daily census time, the bed-day for their ward
// and the daily nursing and doctor fees are posted to the inpatient bill. ipd_daily_charges
// records what was posted for which day, so a day is never charged twice (the job can rerun or
// catch up after downtime). Deposits are payments taken on the open inpatient bill before
// charges accrue; they may run ahead of the charges.

/** @param {import('knex').Knex} knex */
export async function up(knex) {
  await knex.raw(`
    ALTER TABLE payments ADD COLUMN is_deposit boolean NOT NULL DEFAULT false;

    CREATE TABLE ipd_daily_charges (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      facility_id  uuid NOT NULL REFERENCES facilities(id),
      admission_id uuid NOT NULL REFERENCES admissions(id),
      charge_date  date NOT NULL,
      kind         text NOT NULL CHECK (kind IN ('bed', 'nursing', 'doctor')),
      ward_id      uuid NOT NULL REFERENCES wards(id),
      bill_item_id uuid REFERENCES bill_items(id),
      created_at   timestamptz NOT NULL DEFAULT now(),
      UNIQUE (admission_id, charge_date, kind)
    );
    CREATE INDEX ipd_daily_charges_admission ON ipd_daily_charges (admission_id, charge_date);
  `);
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
  await knex.raw(`
    DROP TABLE IF EXISTS ipd_daily_charges;
    ALTER TABLE payments DROP COLUMN IF EXISTS is_deposit;
  `);
}
