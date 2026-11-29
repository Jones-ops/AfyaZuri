import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { todayNairobi } from '@afyazuri/shared';
import { api, qs } from '../api.js';
import { Can, useAuth } from '../auth.jsx';
import { Badge, EmptyState, ErrorMessage, Field, PageHeader, Spinner } from '../components/ui.jsx';

const hm = (m) =>
  m == null ? '—' : m >= 60 ? `${Math.floor(m / 60)} h ${Math.round(m % 60)} min` : `${Math.round(m)} min`;
const shift = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Share within target as a small bar (green ≥ 80 %, amber ≥ 50 %, red below). */
function Within({ pct }) {
  if (pct == null) return '—';
  const tone = pct >= 80 ? 'bg-emerald-500' : pct >= 50 ? 'bg-amber-500' : 'bg-red-500';
  return (
    <span className="flex items-center gap-2">
      <span className="h-2 w-20 overflow-hidden rounded-full bg-slate-200 shadow-[inset_0_1px_1px_rgb(0_0_0/0.1)]">
        <span className={`block h-full ${tone}`} style={{ width: `${Math.min(pct, 100)}%` }} />
      </span>
      <span className="tabular-nums">{pct}%</span>
    </span>
  );
}

/** Turnaround times for the lab and imaging: where time goes, and what is overdue now. */
export default function Turnaround() {
  const { canAny } = useAuth();
  const [params, setParams] = useSearchParams();
  const today = todayNairobi();
  const kind = params.get('kind') === 'imaging' ? 'imaging' : 'lab';
  const [range, setRange] = useState({ from: shift(today, -6), to: today });
  const q = useQuery({
    queryKey: ['tat', kind, range],
    queryFn: () => api.get(`/reports/turnaround${qs({ kind, ...range })}`),
    enabled: range.from <= range.to,
  });
  const rows = q.data ? (kind === 'lab' ? q.data.tests : q.data.studies) : [];
  const stageNames = kind === 'lab' ? ['collect', 'receive', 'result', 'verify'] : ['perform', 'report', 'release'];
  const stageLabel = {
    collect: 'Order → collect',
    receive: 'Collect → receive',
    result: 'Receive → result',
    verify: 'Result → verify',
    perform: 'Order → performed',
    report: 'Performed → reported',
    release: 'Reported → released',
  };
  return (
    <>
      <PageHeader
        title="Turnaround times"
        description="From order to released result, per test or study, against each target."
      />
      <div role="tablist" aria-label="Department" className="mb-4 flex gap-1">
        {[
          ['lab', 'Laboratory', ['reports.operational.read', 'lab.results.verify']],
          ['imaging', 'Imaging', ['reports.operational.read', 'imaging.report']],
        ]
          .filter(([, , perms]) => canAny(perms))
          .map(([k, l]) => (
            <button
              key={k}
              role="tab"
              aria-selected={kind === k}
              className={kind === k ? 'btn-primary' : 'btn-secondary'}
              onClick={() => setParams({ kind: k })}
            >
              {l}
            </button>
          ))}
      </div>
      <div className="card mb-4 flex flex-wrap items-end gap-3 p-4">
        <Field label="From">
          <input
            className="input"
            type="date"
            max={today}
            value={range.from}
            onChange={(e) => setRange({ ...range, from: e.target.value })}
          />
        </Field>
        <Field label="To">
          <input
            className="input"
            type="date"
            max={today}
            value={range.to}
            onChange={(e) => setRange({ ...range, to: e.target.value })}
          />
        </Field>
        <Can perm="reports.export">
          <a
            className="btn-secondary"
            href={`/api/v1/reports/turnaround${qs({ kind, ...range, format: 'csv' })}`}
            download
          >
            Download CSV
          </a>
        </Can>
      </div>
      {q.isPending ? (
        <div className="card">
          <Spinner />
        </div>
      ) : q.error ? (
        <ErrorMessage error={q.error} />
      ) : (
        <>
          <p className="mb-3 text-sm text-slate-700">
            {q.data.released} released · <strong>{q.data.withinTarget ?? '—'}%</strong> within target
          </p>
          <section className="card mb-4 overflow-x-auto" aria-label="Turnaround by test">
            {rows.length === 0 ? (
              <EmptyState title="Nothing released in this period" />
            ) : (
              <table className="table-base">
                <thead>
                  <tr>
                    <th>{kind === 'lab' ? 'Test' : 'Study'}</th>
                    <th className="text-right">Released</th>
                    <th className="text-right">Target</th>
                    <th className="text-right">Median</th>
                    <th className="text-right">90th pct</th>
                    <th>Within target</th>
                    {stageNames.map((s) => (
                      <th key={s} className="text-right">
                        {stageLabel[s]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.code}>
                      <td>
                        {r.name}
                        {r.critical > 0 && (
                          <span className="ml-1">
                            <Badge tone="red">{r.critical} critical</Badge>
                          </span>
                        )}
                        {r.amended > 0 && (
                          <span className="ml-1">
                            <Badge tone="amber">{r.amended} amended</Badge>
                          </span>
                        )}
                      </td>
                      <td className="text-right tabular-nums">{r.released}</td>
                      <td className="text-right tabular-nums">{hm(r.targetMinutes)}</td>
                      <td className="text-right tabular-nums">{hm(r.medianMinutes)}</td>
                      <td className="text-right tabular-nums">{hm(r.p90Minutes)}</td>
                      <td>
                        <Within pct={r.withinTargetPct} />
                      </td>
                      {stageNames.map((s) => (
                        <td key={s} className="text-right tabular-nums">
                          {hm(r.stages[s])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
          {q.data.open.some((o) => o.overdue > 0) && (
            <section className="card p-4" aria-label="Overdue now">
              <h2 className="mb-2 font-semibold">Open and overdue right now</h2>
              <ul className="flex flex-wrap gap-2">
                {q.data.open
                  .filter((o) => o.overdue > 0)
                  .map((o) => (
                    <li key={o.name}>
                      <Badge tone="red">
                        {o.name}: {o.overdue} of {o.open} overdue
                      </Badge>
                    </li>
                  ))}
              </ul>
            </section>
          )}
        </>
      )}
    </>
  );
}
