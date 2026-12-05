import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api.js';
import { useAuth } from '../auth.jsx';
import { BedPicker } from '../components/ipd/BedPicker.jsx';
import { Badge, EmptyState, ErrorMessage, Field, PageHeader, Spinner, formatDateTime } from '../components/ui.jsx';

export const BED_TONE = {
  available: 'green',
  occupied: 'red',
  reserved: 'blue',
  cleaning: 'amber',
  out_of_service: 'slate',
};
const label = (s) => s.replace(/_/g, ' ');
const newKey = () => crypto.randomUUID();

function BedActions({ bed, onDone }) {
  const [mode, setMode] = useState(null);
  const [note, setNote] = useState('');
  const [mrn, setMrn] = useState('');
  const [hours, setHours] = useState(4);
  const key = useRef(newKey());
  const m = useMutation({
    mutationFn: async (status) => {
      const body =
        status === 'reserved'
          ? {
              status,
              note: note || null,
              mrn: mrn.trim(),
              until: new Date(Date.now() + hours * 3600_000).toISOString(),
            }
          : { status, note: note || null };
      return api.post(`/ipd/beds/${bed.id}/status`, body, { 'Idempotency-Key': key.current });
    },
    onSuccess: () => {
      key.current = newKey();
      setMode(null);
      setNote('');
      setMrn('');
      onDone();
    },
  });
  if (bed.status === 'occupied') return null;
  return (
    <div className="mt-2 space-y-2 text-xs">
      <ErrorMessage error={m.error} />
      <div className="flex flex-wrap gap-1">
        {bed.status !== 'available' && (
          <button type="button" className="btn-secondary min-h-8 px-2 text-xs" onClick={() => m.mutate('available')}>
            {bed.status === 'cleaning' ? 'Cleaned' : 'Available'}
          </button>
        )}
        {bed.status === 'available' && (
          <>
            <button type="button" className="btn-secondary min-h-8 px-2 text-xs" onClick={() => m.mutate('cleaning')}>
              Cleaning
            </button>
            <button type="button" className="btn-secondary min-h-8 px-2 text-xs" onClick={() => setMode('oos')}>
              Out of service
            </button>
            <button type="button" className="btn-secondary min-h-8 px-2 text-xs" onClick={() => setMode('reserve')}>
              Reserve
            </button>
          </>
        )}
      </div>
      {mode === 'oos' && (
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            m.mutate('out_of_service');
          }}
        >
          <input
            className="input min-h-8 text-xs"
            placeholder="Why?"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button className="btn-primary min-h-8 px-2 text-xs" disabled={note.trim().length < 3 || m.isPending}>
            Save
          </button>
        </form>
      )}
      {mode === 'reserve' && (
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            m.mutate('reserved');
          }}
        >
          <input
            className="input min-h-8 text-xs"
            placeholder="Patient MRN"
            value={mrn}
            onChange={(e) => setMrn(e.target.value)}
          />
          <div className="flex gap-1">
            <select
              className="input min-h-8 text-xs"
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
              aria-label="Hold for"
            >
              {[2, 4, 8, 12, 24].map((h) => (
                <option key={h} value={h}>
                  for {h} h
                </option>
              ))}
            </select>
            <button className="btn-primary min-h-8 px-2 text-xs" disabled={!mrn.trim() || m.isPending}>
              Hold
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function Transfer({ occupant, onDone }) {
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const key = useRef(newKey());
  const m = useMutation({
    mutationFn: () =>
      api.post(
        `/ipd/admissions/${occupant.admissionId}/transfer`,
        { bedId: target.split('|')[1], reason },
        { 'Idempotency-Key': key.current },
      ),
    onSuccess: () => {
      key.current = newKey();
      onDone();
    },
  });
  return (
    <form
      className="mt-2 space-y-1 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        m.mutate();
      }}
    >
      <ErrorMessage error={m.error} />
      <BedPicker value={target} onChange={setTarget} sex={occupant.sex} />
      <input
        className="input min-h-8 text-xs"
        placeholder="Reason for the move"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button
        className="btn-primary min-h-8 px-2 text-xs"
        disabled={!target || reason.trim().length < 3 || m.isPending}
      >
        Move patient
      </button>
    </form>
  );
}

function BedCard({ bed, canManage, canTransfer, onChange }) {
  const [moving, setMoving] = useState(false);
  const o = bed.occupant;
  return (
    <div
      className={`bed-card bed-${bed.status} rounded-lg border p-2 text-sm shadow-sm transition`}
      data-testid={`bed-${bed.label}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{bed.label}</span>
        <Badge tone={BED_TONE[bed.status]}>{label(bed.status)}</Badge>
      </div>
      {o && (
        <div className="mt-1 space-y-0.5">
          <Link to={`/ipd/admissions/${o.admissionId}`} className="block font-medium text-teal-800 hover:underline">
            {o.name}
          </Link>
          <div className="text-xs text-slate-500">
            {o.mrn} · {o.sex === 'female' ? 'F' : o.sex === 'male' ? 'M' : '–'} {o.age} y · day {o.days}
          </div>
          {o.diagnosis && <div className="truncate text-xs text-slate-600">{o.diagnosis}</div>}
          {canTransfer && (
            <button type="button" className="text-xs text-teal-700 underline" onClick={() => setMoving((v) => !v)}>
              {moving ? 'Cancel move' : 'Move bed'}
            </button>
          )}
          {moving && (
            <Transfer
              occupant={o}
              onDone={() => {
                setMoving(false);
                onChange();
              }}
            />
          )}
        </div>
      )}
      {bed.reservedFor && (
        <div className="mt-1 text-xs text-blue-800">
          Held for {bed.reservedFor.name} ({bed.reservedFor.mrn}) until {formatDateTime(bed.reservedFor.until)}
        </div>
      )}
      {bed.note && bed.status !== 'reserved' && <div className="mt-1 text-xs text-slate-500">{bed.note}</div>}
      {canManage && <BedActions bed={bed} onDone={onChange} />}
    </div>
  );
}

function Admissions({ wardId }) {
  const [q, setQ] = useState('');
  const list = useQuery({
    queryKey: ['ipd', 'admissions', wardId, q],
    queryFn: () => api.get(`/ipd/admissions${qs({ wardId, q })}`),
  });
  return (
    <section className="card p-4">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <h2 className="font-semibold">Current admissions</h2>
        <Field label="Find">
          <input
            className="input"
            placeholder="Name, MRN or ADM number"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </Field>
      </div>
      {list.isPending ? (
        <Spinner />
      ) : list.error ? (
        <ErrorMessage error={list.error} />
      ) : !list.data.data.length ? (
        <EmptyState title="No one admitted" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="py-1">Admission</th>
                <th>Patient</th>
                <th>Ward · bed</th>
                <th>Diagnosis</th>
                <th>Admitted</th>
                <th>Day</th>
              </tr>
            </thead>
            <tbody>
              {list.data.data.map((a) => (
                <tr key={a.id} className="border-t border-slate-100">
                  <td className="py-1.5">
                    <Link to={`/ipd/admissions/${a.id}`} className="font-medium text-teal-800 hover:underline">
                      {a.admissionNumber}
                    </Link>
                  </td>
                  <td>
                    {a.patient} <span className="text-xs text-slate-500">{a.mrn}</span>
                  </td>
                  <td>
                    {a.ward} · {a.bed ?? '–'}
                  </td>
                  <td className="max-w-56 truncate">{a.diagnosis ?? '–'}</td>
                  <td>{formatDateTime(a.admittedAt)}</td>
                  <td>{a.days}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Wards: the live bed board and current admissions. */
export default function Wards() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const wardId = params.get('ward') ?? '';
  const board = useQuery({ queryKey: ['ipd', 'beds'], queryFn: () => api.get('/ipd/beds'), refetchInterval: 30_000 });
  const refresh = () => qc.invalidateQueries({ queryKey: ['ipd'] });
  if (board.isPending) return <Spinner label="Loading beds…" rows={6} />;
  if (board.error) return <ErrorMessage error={board.error} />;
  const wards = board.data.data;
  const shown = wardId ? wards.filter((w) => w.id === wardId) : wards;
  const total = (k) => shown.reduce((n, w) => n + w.counts[k], 0);
  return (
    <>
      <PageHeader
        title="Wards"
        description={`${total('occupied')} occupied · ${total('available')} free · ${total('reserved')} reserved · ${total('cleaning')} cleaning`}
        actions={
          <select
            className="input"
            value={wardId}
            onChange={(e) => setParams(e.target.value ? { ward: e.target.value } : {})}
            aria-label="Ward"
          >
            <option value="">All wards</option>
            {wards.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        }
      />
      <div className="space-y-4">
        {shown.map((w) => (
          <section key={w.id} className="card p-4" aria-label={w.name}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">
                {w.name}{' '}
                <span className="text-xs font-normal text-slate-500">
                  {w.department} · {w.gender}
                </span>
              </h2>
              <div className="flex flex-wrap gap-1 text-xs">
                {Object.entries(w.counts)
                  .filter(([, n]) => n)
                  .map(([s, n]) => (
                    <Badge key={s} tone={BED_TONE[s]}>
                      {n} {label(s)}
                    </Badge>
                  ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
              {w.beds.map((b) => (
                <BedCard
                  key={b.id}
                  bed={b}
                  canManage={can('ipd.beds.manage')}
                  canTransfer={can('ipd.transfer')}
                  onChange={refresh}
                />
              ))}
            </div>
          </section>
        ))}
        <Admissions wardId={wardId || undefined} />
      </div>
    </>
  );
}
