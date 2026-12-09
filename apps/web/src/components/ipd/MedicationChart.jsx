import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { MAR_LABEL, FREQUENCIES, nairobiDate, todayNairobi } from '@afyazuri/shared';
import { api, qs } from '../../api.js';
import { useAuth } from '../../auth.jsx';
import { Badge, EmptyState, ErrorMessage, Spinner, formatDateTime } from '../ui.jsx';

const STATE = {
  given: { tone: 'green', text: 'Given' },
  held: { tone: 'amber', text: 'Held' },
  refused: { tone: 'amber', text: 'Refused' },
  missed: { tone: 'red', text: 'Missed' },
  not_available: { tone: 'amber', text: 'Not available' },
  due: { tone: 'blue', text: 'Due now' },
  overdue: { tone: 'red', text: 'Overdue' },
  upcoming: { tone: 'slate', text: 'Later' },
};
const hhmm = (t) =>
  new Intl.DateTimeFormat('en-KE', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Africa/Nairobi',
  }).format(new Date(t));
const shiftDay = (ymd, n) => nairobiDate(new Date(Date.parse(`${ymd}T09:00:00Z`) + n * 86_400_000));

function ChartForm({ admissionId, line, dueAt, onDone, onCancel }) {
  const [status, setStatus] = useState('given');
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const key = useRef(crypto.randomUUID());
  const m = useMutation({
    mutationFn: () =>
      api.post(
        `/ipd/admissions/${admissionId}/mar`,
        {
          prescriptionItemId: line.prescriptionItemId,
          scheduledFor: dueAt ?? undefined,
          status,
          reason: status === 'given' ? null : reason,
          notes: notes || null,
          clientId: key.current,
        },
        { 'Idempotency-Key': key.current },
      ),
    onSuccess: onDone,
  });
  const needsReason = status !== 'given';
  return (
    <form
      className="mt-2 space-y-2 rounded-md border border-slate-200 bg-white/80 p-2 text-sm"
      aria-label={`Chart ${line.drug}${dueAt ? ` at ${hhmm(dueAt)}` : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        m.mutate();
      }}
    >
      <ErrorMessage error={m.error} />
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Outcome">
        {Object.entries(MAR_LABEL).map(([k, v]) => (
          <label key={k} className={`chip cursor-pointer ${status === k ? 'chip-on' : ''}`}>
            <input
              type="radio"
              className="sr-only"
              name="outcome"
              checked={status === k}
              onChange={() => setStatus(k)}
            />
            {v}
          </label>
        ))}
      </div>
      {needsReason && (
        <input
          className="input"
          placeholder="Reason (required)"
          aria-label="Reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      )}
      <input
        className="input"
        placeholder="Note (optional)"
        aria-label="Note"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
      />
      <div className="flex gap-2">
        <button className="btn-primary min-h-9" disabled={m.isPending || (needsReason && reason.trim().length < 3)}>
          {status === 'given' ? `Given ${line.dose}` : 'Save'}
        </button>
        <button type="button" className="btn-secondary min-h-9" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Entry({ e, canChart, onChange }) {
  const [voiding, setVoiding] = useState(false);
  const [reason, setReason] = useState('');
  const key = useRef(crypto.randomUUID());
  const m = useMutation({
    mutationFn: () => api.post(`/ipd/mar/${e.id}/void`, { reason }, { 'Idempotency-Key': key.current }),
    onSuccess: onChange,
  });
  return (
    <div className={`text-xs ${e.voided ? 'text-slate-400 line-through' : 'text-slate-600'}`}>
      {e.status === 'given' ? `${e.dose} ${e.route} at ${hhmm(e.givenAt)}` : `${MAR_LABEL[e.status]}: ${e.reason}`} ·{' '}
      {e.recordedBy}
      {e.notes && ` · ${e.notes}`}
      {e.voided && <span className="no-underline"> (voided: {e.voided.reason})</span>}
      {canChart && !e.voided && !voiding && (
        <button type="button" className="ml-2 text-teal-700 underline" onClick={() => setVoiding(true)}>
          Void
        </button>
      )}
      {voiding && (
        <form
          className="mt-1 flex gap-1"
          onSubmit={(ev) => {
            ev.preventDefault();
            m.mutate();
          }}
        >
          <input
            className="input min-h-8 text-xs"
            placeholder="Why is this entry wrong?"
            value={reason}
            onChange={(ev) => setReason(ev.target.value)}
          />
          <button className="btn-secondary min-h-8 px-2 text-xs" disabled={reason.trim().length < 5 || m.isPending}>
            Void entry
          </button>
          <ErrorMessage error={m.error} />
        </form>
      )}
    </div>
  );
}

function Line({ admissionId, line, canChart, onChange }) {
  const [open, setOpen] = useState(null); // due time being charted, or 'prn'
  const done = () => {
    setOpen(null);
    onChange();
  };
  return (
    <li className="rounded-lg border border-slate-200 bg-white p-3 shadow-sm" aria-label={line.drug}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-semibold text-slate-900">
            {line.drug} {line.stoppedAt && <Badge tone="slate">stopped</Badge>}
          </div>
          <div className="text-sm text-slate-600">
            {line.dose} {line.route} · {FREQUENCIES[line.frequency]?.label ?? line.frequency}
            {line.instructions && ` · ${line.instructions}`}
          </div>
          <div className="text-xs text-slate-500">
            {line.rxNumber} · {line.prescriber}
            {line.stoppedAt &&
              ` · stopped ${formatDateTime(line.stoppedAt)}${line.stopReason ? `: ${line.stopReason}` : ''}`}
          </div>
        </div>
        {!line.scheduled && canChart && !line.stoppedAt && open !== 'prn' && (
          <button type="button" className="btn-secondary min-h-9" onClick={() => setOpen('prn')}>
            Record a dose
          </button>
        )}
      </div>
      {line.slots.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {line.slots.map((s) => {
            const st = STATE[s.state];
            const chartable = canChart && !s.entry && s.state !== 'upcoming';
            return (
              <div key={s.dueAt} className="min-w-28">
                <button
                  type="button"
                  disabled={!chartable}
                  onClick={() => setOpen(s.dueAt)}
                  className={`mar-slot mar-${s.state} w-full rounded-md border px-2 py-1 text-left text-sm`}
                  aria-label={`${hhmm(s.dueAt)} ${st.text}`}
                >
                  <span className="font-semibold tabular-nums">{hhmm(s.dueAt)}</span>{' '}
                  <Badge tone={st.tone}>{st.text}</Badge>
                </button>
                {s.entry && <Entry e={s.entry} canChart={canChart} onChange={onChange} />}
                {s.voided.map((v) => (
                  <Entry key={v.id} e={v} canChart={false} onChange={onChange} />
                ))}
              </div>
            );
          })}
        </div>
      )}
      {open && open !== 'prn' && (
        <ChartForm admissionId={admissionId} line={line} dueAt={open} onDone={done} onCancel={() => setOpen(null)} />
      )}
      {open === 'prn' && (
        <ChartForm admissionId={admissionId} line={line} onDone={done} onCancel={() => setOpen(null)} />
      )}
      {line.asNeeded.length > 0 && (
        <div className="mt-2 space-y-1">
          {line.asNeeded.map((e) => (
            <Entry key={e.id} e={e} canChart={canChart} onChange={onChange} />
          ))}
        </div>
      )}
    </li>
  );
}

/** One day of the medication administration record for an admission. */
export default function MedicationChart({ admissionId, active }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [date, setDate] = useState(todayNairobi());
  const q = useQuery({
    queryKey: ['ipd', 'mar', admissionId, date],
    queryFn: () => api.get(`/ipd/admissions/${admissionId}/mar${qs({ date })}`),
    refetchInterval: 60_000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['ipd', 'mar', admissionId] });
  const canChart = active && can('ipd.mar.write');
  const today = todayNairobi();
  return (
    <section className="space-y-3" aria-label="Medication chart">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="btn-secondary min-h-9 px-2"
            onClick={() => setDate(shiftDay(date, -1))}
            aria-label="Previous day"
          >
            ‹
          </button>
          <input
            type="date"
            className="input min-h-9 w-40"
            aria-label="Day"
            value={date}
            max={shiftDay(today, 1)}
            onChange={(e) => e.target.value && setDate(e.target.value)}
          />
          <button
            type="button"
            className="btn-secondary min-h-9 px-2"
            onClick={() => setDate(shiftDay(date, 1))}
            aria-label="Next day"
            disabled={date >= shiftDay(today, 1)}
          >
            ›
          </button>
          {date !== today && (
            <button type="button" className="btn-secondary min-h-9" onClick={() => setDate(today)}>
              Today
            </button>
          )}
        </div>
        {q.data && (
          <div className="flex flex-wrap gap-1 text-xs">
            {q.data.summary.overdue > 0 && <Badge tone="red">{q.data.summary.overdue} overdue</Badge>}
            {q.data.summary.due > 0 && <Badge tone="blue">{q.data.summary.due} due now</Badge>}
            <Badge tone="green">{q.data.summary.given} given</Badge>
            {q.data.summary.notGiven > 0 && <Badge tone="amber">{q.data.summary.notGiven} not given</Badge>}
          </div>
        )}
      </div>
      {q.isPending ? (
        <Spinner />
      ) : q.error ? (
        <ErrorMessage error={q.error} />
      ) : !q.data.lines.length ? (
        <EmptyState title="No medicines on this day">
          Medicines prescribed in the inpatient visit appear here.
        </EmptyState>
      ) : (
        <ul className="space-y-2">
          {q.data.lines.map((l) => (
            <Line
              key={l.prescriptionItemId}
              admissionId={admissionId}
              line={l}
              canChart={canChart}
              onChange={refresh}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
