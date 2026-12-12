import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import AdmissionBill from '../components/ipd/AdmissionBill.jsx';
import MedicationChart from '../components/ipd/MedicationChart.jsx';
import VitalsChart from '../components/ipd/VitalsChart.jsx';
import { Badge, ErrorMessage, PageHeader, PageSkeleton, Spinner, formatDateTime } from '../components/ui.jsx';

/** One admission: where the patient is, why they came in, and every bed they have been in. */
export default function Admission() {
  const { id } = useParams();
  const q = useQuery({ queryKey: ['ipd', 'admission', id], queryFn: () => api.get(`/ipd/admissions/${id}`) });
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'overview';
  const { can } = useAuth();
  const clinical = useQuery({
    queryKey: ['clinical', q.data?.encounterId],
    queryFn: () => api.get(`/encounters/${q.data.encounterId}/clinical`),
    enabled: tab === 'vitals' && !!q.data && can('emr.read'),
    retry: false,
  });
  if (q.isPending) return <PageSkeleton />;
  if (q.error) return <ErrorMessage error={q.error} />;
  const a = q.data;
  return (
    <>
      <PageHeader
        title={`${a.patient.name} · ${a.admissionNumber}`}
        description={
          <>
            <Badge tone={a.status === 'admitted' ? 'teal' : 'slate'}>{a.status}</Badge> {a.patient.mrn} ·{' '}
            {a.patient.sex} · {a.patient.age} · day {a.lengthOfStayDays}
          </>
        }
        actions={
          <>
            <Link to={`/encounters/${a.encounterId}`} className="btn-primary">
              Inpatient visit
            </Link>
            <Link to="/wards" className="btn-secondary">
              Bed board
            </Link>
          </>
        }
      />
      <div role="tablist" aria-label="Admission" className="mb-4 flex flex-wrap gap-1 border-b border-slate-200 pb-2">
        {[
          ['overview', 'Overview'],
          ['mar', 'Medication chart'],
          ['vitals', 'Vitals chart'],
        ].map(([k, l]) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            className={`nav-item rounded-md px-3 py-1.5 text-sm font-medium ${tab === k ? 'text-brand-800' : 'text-slate-700 hover:bg-white'}`}
            onClick={() => setParams(k === 'overview' ? {} : { tab: k })}
          >
            {l}
          </button>
        ))}
      </div>
      {tab === 'mar' && <MedicationChart admissionId={a.id} active={a.status === 'admitted'} />}
      {tab === 'vitals' &&
        (clinical.isPending ? (
          <Spinner />
        ) : clinical.error ? (
          <ErrorMessage error={clinical.error} />
        ) : (
          <section className="card p-4">
            <VitalsChart
              vitals={clinical.data.vitals}
              adult={a.patient.age.endsWith(' y') && parseInt(a.patient.age, 10) >= 12}
            />
          </section>
        ))}
      {tab === 'overview' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="card space-y-2 p-4 text-sm">
            <h2 className="font-semibold">Admission</h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
              <dt className="text-slate-500">Ward · bed</dt>
              <dd>
                {a.ward.name} · {a.bed?.label ?? '–'}
              </dd>
              <dt className="text-slate-500">Diagnosis</dt>
              <dd>
                {a.admittingDiagnosis}
                {a.icdCode && <span className="text-slate-500"> ({a.icdCode})</span>}
              </dd>
              {a.reason && (
                <>
                  <dt className="text-slate-500">Reason</dt>
                  <dd className="whitespace-pre-line">{a.reason}</dd>
                </>
              )}
              <dt className="text-slate-500">Admitted</dt>
              <dd>
                {formatDateTime(a.admittedAt)} by {a.admittedBy}
              </dd>
              {a.expectedDischarge && (
                <>
                  <dt className="text-slate-500">Expected home</dt>
                  <dd>{a.expectedDischarge}</dd>
                </>
              )}
              {a.sourceEncounterId && (
                <>
                  <dt className="text-slate-500">From visit</dt>
                  <dd>
                    <Link to={`/encounters/${a.sourceEncounterId}`} className="text-teal-800 hover:underline">
                      Outpatient visit
                    </Link>
                  </dd>
                </>
              )}
            </dl>
          </section>
          <section className="card p-4 text-sm">
            <h2 className="mb-2 font-semibold">Bed history</h2>
            <ol className="space-y-2">
              {a.bedHistory.map((m, i) => (
                <li key={i} className="rounded-md border border-slate-200 bg-white/70 p-2">
                  <div className="font-medium">
                    {m.ward} · {m.bed} {!m.to && <Badge tone="teal">now</Badge>}
                  </div>
                  <div className="text-xs text-slate-500">
                    {formatDateTime(m.from)} → {m.to ? formatDateTime(m.to) : 'now'} · {m.reason} · {m.by}
                  </div>
                </li>
              ))}
            </ol>
          </section>
          <AdmissionBill admissionId={a.id} />
        </div>
      )}
    </>
  );
}
