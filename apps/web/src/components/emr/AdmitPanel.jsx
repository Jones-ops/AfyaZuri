import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api.js';
import { BedPicker } from '../ipd/BedPicker.jsx';
import { ErrorMessage, Field } from '../ui.jsx';

/** Admit the patient from this outpatient or emergency visit. */
export default function AdmitPanel({ encounterId, patient }) {
  const [open, setOpen] = useState(false);
  const [bed, setBed] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [reason, setReason] = useState('');
  const [expected, setExpected] = useState('');
  const key = useRef(crypto.randomUUID());
  const qc = useQueryClient();
  const nav = useNavigate();
  const m = useMutation({
    mutationFn: () => {
      const [wardId, bedId] = bed.split('|');
      return api.post(
        '/ipd/admissions',
        {
          patientId: patient.id,
          sourceEncounterId: encounterId,
          wardId,
          bedId,
          admittingDiagnosis: diagnosis,
          reason: reason || null,
          expectedDischarge: expected || null,
          clientId: key.current,
        },
        { 'Idempotency-Key': key.current },
      );
    },
    onSuccess: (adm) => {
      qc.invalidateQueries({ queryKey: ['ipd'] });
      qc.invalidateQueries({ queryKey: ['encounter', encounterId] });
      nav(`/ipd/admissions/${adm.id}`);
    },
  });
  if (!open)
    return (
      <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>
        Admit
      </button>
    );
  return (
    <section className="card w-full space-y-3 p-4" aria-label="Admit patient">
      <h2 className="font-semibold">Admit {patient.fullName ?? ''}</h2>
      <ErrorMessage error={m.error} />
      <form
        className="grid gap-3 md:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          m.mutate();
        }}
      >
        <Field label="Ward and bed" required>
          <BedPicker value={bed} onChange={setBed} sex={patient.sex} includeReservedFor={patient.mrn} />
        </Field>
        <Field label="Admitting diagnosis" required>
          <input className="input" value={diagnosis} onChange={(e) => setDiagnosis(e.target.value)} />
        </Field>
        <Field label="Reason for admission">
          <textarea className="input min-h-16 py-2" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <Field label="Expected discharge">
          <input type="date" className="input" value={expected} onChange={(e) => setExpected(e.target.value)} />
        </Field>
        <div className="flex gap-2 md:col-span-2">
          <button className="btn-primary" disabled={!bed || diagnosis.trim().length < 3 || m.isPending}>
            {m.isPending ? 'Admitting…' : 'Admit to ward'}
          </button>
          <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>
            Cancel
          </button>
        </div>
        <p className="text-xs text-slate-500 md:col-span-2">
          This visit closes and an inpatient visit opens, billed at discharge. The admission fee is added.
        </p>
      </form>
    </section>
  );
}
