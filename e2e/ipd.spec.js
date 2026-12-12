import { expect, test } from '@playwright/test';
import { cap, letters, signIn } from './helpers.js';

const H = { 'X-Afyazuri-Client': '1' };

test('admission from a visit, then a bed move on the bed board', async ({ browser }) => {
  const rec = await (await browser.newContext()).newPage();
  await signIn(rec, 'records');
  const patient = await (
    await rec.request.post('/api/v1/patients', {
      headers: H,
      data: {
        firstName: cap(letters(7)),
        lastName: cap(letters(8)),
        sex: 'female',
        dateOfBirth: '1990-03-03',
        phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      },
    })
  ).json();
  const visit = await (
    await rec.request.post('/api/v1/encounters', { headers: H, data: { patientId: patient.id } })
  ).json();

  // Doctor admits from the visit. A male ward is not offered for a female patient.
  const doc = await (await browser.newContext()).newPage();
  await signIn(doc, 'doctor');
  await doc.goto(`/encounters/${visit.id}`);
  await doc.getByRole('button', { name: 'Admit', exact: true }).click();
  const form = doc.getByRole('region', { name: 'Admit patient' });
  const bed = form.getByLabel('Ward and bed');
  await expect(bed.locator('option', { hasText: /^Male Medical/ })).toHaveCount(0);
  const firstFemaleBed = await bed.locator('option', { hasText: 'Female Medical' }).first().getAttribute('value');
  await bed.selectOption(firstFemaleBed);
  await expect(form.getByRole('button', { name: 'Admit to ward' })).toBeDisabled();
  await form.getByLabel(/Admitting diagnosis/).fill('Severe malaria');
  await form.getByRole('button', { name: 'Admit to ward' }).click();
  await expect(doc.getByRole('heading', { name: /ADM-\d{4}-\d{6}/ })).toBeVisible();
  await expect(doc.getByText('Female Medical Ward').first()).toBeVisible();

  // The outpatient visit is now closed and points to the admission.
  await doc.goto(`/encounters/${visit.id}`);
  await expect(doc.getByText(/Admitted to Female Medical/)).toBeVisible();

  // Ward nurse sees the patient on the bed board and moves them.
  const nurse = await (await browser.newContext()).newPage();
  await signIn(nurse, 'wardnurse');
  await nurse.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Wards' }).click();
  const ward = nurse.getByRole('region', { name: 'Female Medical Ward' });
  const card = ward.locator('.bed-card').filter({ hasText: patient.mrn });
  await expect(card).toContainText('occupied');
  const fromLabel = (await card.locator('span.font-semibold').textContent()).trim();
  await card.getByRole('button', { name: 'Move bed' }).click();
  const picker = card.getByLabel('Ward and bed');
  const target = await picker.locator('option', { hasText: 'Female Medical' }).first().getAttribute('value');
  await picker.selectOption(target);
  await card.getByPlaceholder('Reason for the move').fill('Closer to the nursing station');
  await card.getByRole('button', { name: 'Move patient' }).click();

  // The old bed needs cleaning; the nurse marks it cleaned.
  const old = ward.getByTestId(`bed-${fromLabel}`);
  await expect(old).toContainText('cleaning');
  await old.getByRole('button', { name: 'Cleaned' }).click();
  await expect(old).toContainText('available');
  await expect(ward.locator('.bed-card').filter({ hasText: patient.mrn })).toContainText('occupied');
});

test('ward nurse charts an as-needed dose and reads the vitals chart', async ({ browser }) => {
  const rec = await (await browser.newContext()).newPage();
  await signIn(rec, 'records');
  const doc = await (await browser.newContext()).newPage();
  await signIn(doc, 'doctor');
  const patient = await (
    await rec.request.post('/api/v1/patients', {
      headers: H,
      data: {
        firstName: cap(letters(7)),
        lastName: cap(letters(8)),
        sex: 'male',
        dateOfBirth: '1975-05-05',
        phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      },
    })
  ).json();
  const wards = (await (await doc.request.get('/api/v1/ipd/beds', { headers: H })).json()).data;
  const ward = wards.find((w) => w.code === 'MMW');
  const adm = await (
    await doc.request.post('/api/v1/ipd/admissions', {
      headers: { ...H, 'Idempotency-Key': `e2e-${Date.now()}` },
      data: {
        patientId: patient.id,
        wardId: ward.id,
        bedId: ward.beds.find((b) => b.status === 'available').id,
        admittingDiagnosis: 'Lobar pneumonia',
      },
    })
  ).json();
  expect(adm.encounterId, JSON.stringify(adm)).toBeTruthy();
  const para = (await (await doc.request.get('/api/v1/formulary?q=paracetamol', { headers: H })).json()).data.find(
    (d) => d.code === 'PARA500',
  );
  const rx = await doc.request.post(`/api/v1/encounters/${adm.encounterId}/prescriptions`, {
    headers: { ...H, 'Idempotency-Key': `e2e-rx-${Date.now()}` },
    data: {
      items: [
        {
          itemId: para.id,
          doseValue: 1000,
          doseUnit: 'mg',
          route: 'oral',
          frequency: 'PRN',
          durationDays: 3,
          quantity: 12,
        },
      ],
    },
  });
  expect(rx.status(), await rx.text()).toBe(201);

  const nurse = await (await browser.newContext()).newPage();
  await signIn(nurse, 'wardnurse');
  for (const t of [38.9, 37.2])
    await nurse.request.post(`/api/v1/encounters/${adm.encounterId}/vitals`, {
      headers: H,
      data: { temperatureC: t, pulse: 96, systolic: 128, diastolic: 82, respRate: 22, spo2: 95 },
    });

  await nurse.goto(`/ipd/admissions/${adm.id}`);
  await nurse.getByRole('tab', { name: 'Medication chart' }).click();
  const line = nurse.getByRole('listitem', { name: para.name });
  await line.getByRole('button', { name: 'Record a dose' }).click();
  const form = line.getByRole('form');
  await form.getByText('Refused').click();
  await expect(form.getByRole('button', { name: 'Save' })).toBeDisabled();
  await form.getByText('Given', { exact: true }).click();
  await form.getByLabel('Note').fill('Temperature 38.9');
  await form.getByRole('button', { name: /Given 1000 mg/ }).click();
  await expect(line).toContainText('1000 mg oral at');
  await expect(nurse.getByText('1 given')).toBeVisible();

  await nurse.getByRole('tab', { name: 'Vitals chart' }).click();
  const temp = nurse.getByRole('figure', { name: 'Temperature' });
  await expect(temp).toContainText('latest 37.2');
  await expect(temp).toContainText('1 flagged');
  await nurse.getByRole('button', { name: 'Show as table' }).click();
  await expect(nurse.getByRole('cell', { name: /Fever/ })).toBeVisible();
});

test('cashier takes a deposit on an inpatient bill; the admission shows the credit', async ({ browser }) => {
  const rec = await (await browser.newContext()).newPage();
  await signIn(rec, 'records');
  const patient = await (
    await rec.request.post('/api/v1/patients', {
      headers: H,
      data: {
        firstName: cap(letters(7)),
        lastName: cap(letters(8)),
        sex: 'male',
        dateOfBirth: '1980-08-08',
        phone: `07${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      },
    })
  ).json();
  const doc = await (await browser.newContext()).newPage();
  await signIn(doc, 'doctor');
  const ward = (await (await doc.request.get('/api/v1/ipd/beds', { headers: H })).json()).data.find(
    (w) => w.code === 'MMW',
  );
  const adm = await (
    await doc.request.post('/api/v1/ipd/admissions', {
      headers: { ...H, 'Idempotency-Key': `e2e-dep-${Date.now()}` },
      data: {
        patientId: patient.id,
        wardId: ward.id,
        bedId: ward.beds.find((b) => b.status === 'available').id,
        admittingDiagnosis: 'Diabetic foot ulcer',
      },
    })
  ).json();
  expect(adm.encounterId, JSON.stringify(adm)).toBeTruthy();

  const cash = await (await browser.newContext()).newPage();
  await signIn(cash, 'cashier');
  const current = await (await cash.request.get('/api/v1/shifts/current', { headers: H })).json();
  if (!current.shift) await cash.request.post('/api/v1/shifts', { headers: H, data: { openingFloat: '0' } });
  const bill = await (await cash.request.get(`/api/v1/encounters/${adm.encounterId}/bill`, { headers: H })).json();
  await cash.goto(`/billing/bills/${bill.id}`);
  const panel = cash.getByRole('region', { name: 'Take payment' });
  await panel.getByLabel(/Deposit/).check();
  await panel.getByLabel('Amount (KES)').fill('10000');
  await panel.getByLabel('Cash handed over').fill('10000');
  await panel.getByRole('button', { name: 'Take deposit' }).click();
  await expect(panel.getByText(/Paid KES\s*10,000/)).toBeVisible();
  // Close the shift again so later tests start without one.
  await cash.request.post('/api/v1/shifts/current/close', {
    headers: H,
    data: { declared: { cash: '10000', mpesa: '0', card: '0', bank: '0' } },
  });

  await doc.goto(`/ipd/admissions/${adm.id}`);
  const card = doc.getByRole('region', { name: 'Inpatient bill' });
  await expect(card).toContainText('In credit');
  await expect(card).toContainText(/of which deposits\s*KES\s*10,000\.00/);
});
