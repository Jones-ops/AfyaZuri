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
