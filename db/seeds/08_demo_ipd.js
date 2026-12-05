// Demo inpatient charges for both demo facilities: an admission fee, a daily bed charge per ward
// (SHA pays a fixed rebate per bed-day; the patient pays the rest), and daily nursing and doctor
// fees. Illustrative prices. Never runs in production. Idempotent per facility.

// code, name, category, unit, cash price, SHA cover [type, value] | null
const ITEMS = [
  ['ADM-FEE', 'Admission fee', 'bed', 'admission', '1000.00', ['full', '0']],
  ['BED-GEN', 'Bed day: general ward', 'bed', 'day', '1500.00', ['fixed', '1200.00']],
  ['BED-PAED', 'Bed day: paediatric ward', 'bed', 'day', '1200.00', ['full', '0']],
  ['BED-MAT', 'Bed day: maternity ward', 'bed', 'day', '2000.00', ['full', '0']],
  ['NURS-DAY', 'Inpatient nursing care (per day)', 'nursing', 'day', '500.00', ['full', '0']],
  ['DOC-DAY', 'Inpatient doctor review (per day)', 'consultation', 'day', '500.00', ['full', '0']],
];
const WARD_BED = { MMW: 'BED-GEN', FMW: 'BED-GEN', PAED: 'BED-PAED', MATW: 'BED-MAT' };

/** @param {import('knex').Knex} knex */
export async function seed(knex) {
  if (process.env.NODE_ENV === 'production' && process.env.SEED_DEMO !== 'true') return;
  for (const kmhfl of ['99001', '99002']) {
    const facility = await knex('facilities').where({ kmhfl_code: kmhfl }).first('id');
    if (!facility || (await knex('charge_items').where({ facility_id: facility.id, code: 'ADM-FEE' }).first('id')))
      continue;
    const f = facility.id;
    const ipd = await knex('departments').where({ facility_id: f, code: 'IPD' }).first('id');
    const cash = await knex('price_lists').where({ facility_id: f, is_default: true }).first('id');
    const shif = await knex('price_lists').where({ facility_id: f, code: 'SHIF' }).first('id');
    const ids = {};
    for (const [code, name, category, unit, price, sha] of ITEMS) {
      const [c] = await knex('charge_items')
        .insert({ facility_id: f, code, name, category, unit, department_id: ipd?.id ?? null })
        .returning('id');
      ids[code] = c.id;
      if (cash)
        await knex('price_list_items').insert({
          facility_id: f,
          price_list_id: cash.id,
          charge_item_id: c.id,
          unit_price: price,
        });
      if (shif && sha)
        await knex('price_list_items').insert({
          facility_id: f,
          price_list_id: shif.id,
          charge_item_id: c.id,
          unit_price: price,
          cover_type: sha[0],
          cover_value: sha[1],
        });
    }
    for (const [ward, code] of Object.entries(WARD_BED))
      await knex('wards').where({ facility_id: f, code: ward }).update({ bed_charge_item_id: ids[code] });
  }
}
