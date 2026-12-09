import { useEffect, useRef, useState } from 'react';
import { formatDateTime } from '../ui.jsx';

// Vitals over an admission as small multiples: one panel per measure (different units never
// share an axis), one series each, the usual adult range as a pale band, and readings flagged
// at the bedside marked in status colours, with the flag text in the tooltip and the table.

const C = {
  series: '#257de0',
  grid: '#e7e7e7',
  axis: '#c2c2c2',
  ink: '#191919',
  ink2: '#666666',
  band: 'rgb(37 125 224 / 0.08)',
  surface: '#ffffff',
  serious: '#f18a59',
  critical: '#dc3c3d',
};

const PANELS = [
  { key: 'temperatureC', title: 'Temperature', unit: '°C', band: [35, 37.5], step: 0.5 },
  { key: 'pulse', title: 'Pulse', unit: '/min', band: [50, 100] },
  {
    key: 'bp',
    title: 'Blood pressure (systolic–diastolic)',
    unit: 'mmHg',
    band: [60, 140],
    fields: ['systolic', 'diastolic'],
  },
  { key: 'respRate', title: 'Respiratory rate', unit: '/min', band: [12, 20] },
  { key: 'spo2', title: 'SpO₂', unit: '%', band: [94, 100] },
];

const H = 132;
const M = { top: 10, right: 12, bottom: 24, left: 40 };

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.max(260, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

function niceTicks(lo, hi, count = 4) {
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const start = Math.floor(lo / step) * step;
  const out = [];
  for (let v = start; v <= hi + step / 2; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

const shortTime = (t) =>
  new Intl.DateTimeFormat('en-KE', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Africa/Nairobi',
  }).format(new Date(t));

function Panel({ panel, readings, adult, width }) {
  const [hover, setHover] = useState(null);
  const fields = panel.fields ?? [panel.key];
  const pts = readings
    .filter((r) => fields.every((f) => r[f] !== null && r[f] !== undefined))
    .map((r) => ({
      r,
      t: new Date(r.recordedAt).getTime(),
      vals: fields.map((f) => Number(r[f])),
      flags: (r.flags ?? []).filter((f) => fields.includes(f.field)),
    }));
  if (!pts.length) return null;
  const all = pts.flatMap((p) => p.vals).concat(adult ? panel.band : []);
  const ticks = niceTicks(Math.min(...all), Math.max(...all));
  const [y0, y1] = [ticks[0], ticks[ticks.length - 1] === ticks[0] ? ticks[0] + 1 : ticks[ticks.length - 1]];
  const tMin = Math.min(...pts.map((p) => p.t));
  const tMax = Math.max(...pts.map((p) => p.t));
  const iw = width - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const x = (t) => M.left + (tMax === tMin ? iw / 2 : ((t - tMin) / (tMax - tMin)) * iw);
  const y = (v) => M.top + ih - ((v - y0) / (y1 - y0)) * ih;
  const worst = (p) => (p.flags.some((f) => f.level === 'critical') ? 'critical' : p.flags.length ? 'serious' : null);
  // Ends and middle, without repeating a label when readings are close together.
  const xTicks = (tMax === tMin ? [tMin] : [tMin, (tMin + tMax) / 2, tMax]).filter(
    (t, i, a) => i === 0 || shortTime(t) !== shortTime(a[i - 1]),
  );
  const flagged = pts.filter((p) => p.flags.length).length;

  const onMove = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * width;
    let best = 0;
    pts.forEach((p, i) => {
      if (Math.abs(x(p.t) - px) < Math.abs(x(pts[best].t) - px)) best = i;
    });
    setHover(best);
  };
  const h = hover === null ? null : pts[hover];
  const fmt = (p) => (fields.length === 2 ? `${p.vals[0]}/${p.vals[1]}` : String(p.vals[0]));

  return (
    <figure className="relative rounded-lg border border-slate-200 bg-white p-3" aria-label={panel.title}>
      <figcaption className="mb-1 flex items-baseline justify-between gap-2 text-sm">
        <span className="font-semibold text-slate-800">
          {panel.title} <span className="font-normal text-slate-500">{panel.unit}</span>
        </span>
        <span className="text-xs text-slate-500">
          latest <strong className="text-slate-900">{fmt(pts[pts.length - 1])}</strong>
          {flagged > 0 && ` · ${flagged} flagged`}
        </span>
      </figcaption>
      <svg
        width={width}
        height={H}
        role="img"
        aria-label={`${panel.title}: ${pts.length} readings, latest ${fmt(pts[pts.length - 1])} ${panel.unit}`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        className="block touch-none"
      >
        {adult && (
          <rect
            x={M.left}
            width={iw}
            y={y(panel.band[1])}
            height={Math.max(0, y(panel.band[0]) - y(panel.band[1]))}
            fill={C.band}
          />
        )}
        {ticks.map((t) => (
          <g key={t}>
            <line x1={M.left} x2={M.left + iw} y1={y(t)} y2={y(t)} stroke={C.grid} strokeWidth="1" />
            <text
              x={M.left - 6}
              y={y(t)}
              dy="0.32em"
              textAnchor="end"
              fontSize="11"
              fill={C.ink2}
              className="tabular-nums"
            >
              {t}
            </text>
          </g>
        ))}
        <line x1={M.left} x2={M.left + iw} y1={M.top + ih} y2={M.top + ih} stroke={C.axis} />
        {xTicks.map((t, i) => (
          <text
            key={i}
            x={x(t)}
            y={H - 6}
            fontSize="11"
            fill={C.ink2}
            textAnchor={tMax === tMin ? 'middle' : i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}
          >
            {shortTime(t)}
          </text>
        ))}
        {fields.length === 1 ? (
          <polyline
            points={pts.map((p) => `${x(p.t)},${y(p.vals[0])}`).join(' ')}
            fill="none"
            stroke={C.series}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ) : (
          pts.map((p, i) => (
            <line
              key={i}
              x1={x(p.t)}
              x2={x(p.t)}
              y1={y(p.vals[0])}
              y2={y(p.vals[1])}
              stroke={C.series}
              strokeWidth="2"
              strokeLinecap="round"
            />
          ))
        )}
        {h && (
          <line
            x1={x(h.t)}
            x2={x(h.t)}
            y1={M.top}
            y2={M.top + ih}
            stroke={C.ink2}
            strokeWidth="1"
            strokeDasharray="2 3"
          />
        )}
        {pts.flatMap((p, i) =>
          p.vals.map((v, j) => {
            const s = worst(p);
            return (
              <circle
                key={`${i}-${j}`}
                cx={x(p.t)}
                cy={y(v)}
                r={hover === i ? 5.5 : 4}
                fill={s ? C[s] : C.series}
                stroke={C.surface}
                strokeWidth="2"
              />
            );
          }),
        )}
      </svg>
      {h && (
        <div
          role="status"
          className="pointer-events-none absolute z-10 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs shadow-lg"
          style={{ left: Math.min(Math.max(x(h.t) - 70, 0), width - 150), top: 30 }}
        >
          <div className="text-sm font-semibold tabular-nums text-slate-900">
            {fmt(h)} <span className="font-normal text-slate-500">{panel.unit}</span>
          </div>
          <div className="text-slate-500">{formatDateTime(h.r.recordedAt)}</div>
          {h.flags.map((f) => (
            <div key={f.field + f.message} className="text-slate-800">
              <span aria-hidden="true" style={{ color: f.level === 'critical' ? C.critical : C.serious }}>
                ▲{' '}
              </span>
              {f.level === 'critical' ? 'Critical: ' : ''}
              {f.message}
            </div>
          ))}
        </div>
      )}
    </figure>
  );
}

/** Vitals trend over an admission, with a table view. */
export default function VitalsChart({ vitals, adult }) {
  const [ref, width] = useWidth();
  const [table, setTable] = useState(false);
  const readings = vitals
    .filter((v) => !v.enteredInError)
    .sort((a, b) => new Date(a.recordedAt) - new Date(b.recordedAt));
  if (!readings.length) return <p className="text-sm text-slate-500">No vitals recorded in this admission yet.</p>;
  const panelWidth = width >= 900 ? Math.floor((width - 12) / 2) - 26 : width - 26;
  return (
    <div ref={ref} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span>
          {adult && (
            <>
              <span
                className="mr-1 inline-block h-3 w-4 rounded-sm align-middle"
                style={{ background: C.band, outline: '1px solid #d6e4f7' }}
              />
              usual adult range ·{' '}
            </>
          )}
          <span className="mr-1 inline-block h-2.5 w-2.5 rounded-full align-middle" style={{ background: C.serious }} />
          flagged ·{' '}
          <span
            className="mr-1 inline-block h-2.5 w-2.5 rounded-full align-middle"
            style={{ background: C.critical }}
          />
          critical
        </span>
        <button type="button" className="btn-secondary min-h-8 px-2 text-xs" onClick={() => setTable((v) => !v)}>
          {table ? 'Show charts' : 'Show as table'}
        </button>
      </div>
      {table ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm tabular-nums">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="py-1">Time</th>
                <th>Temp °C</th>
                <th>Pulse</th>
                <th>BP</th>
                <th>RR</th>
                <th>SpO₂ %</th>
                <th>Flags</th>
                <th>By</th>
              </tr>
            </thead>
            <tbody>
              {readings.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="py-1">{formatDateTime(r.recordedAt)}</td>
                  <td>{r.temperatureC ?? '–'}</td>
                  <td>{r.pulse ?? '–'}</td>
                  <td>{r.systolic ? `${r.systolic}/${r.diastolic ?? '–'}` : '–'}</td>
                  <td>{r.respRate ?? '–'}</td>
                  <td>{r.spo2 ?? '–'}</td>
                  <td className="text-xs">{(r.flags ?? []).map((f) => f.message).join('; ') || '–'}</td>
                  <td className="text-xs">{r.recordedBy?.name ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid gap-3 min-[900px]:grid-cols-2">
          {PANELS.map((p) => (
            <Panel key={p.key} panel={p} readings={readings} adult={adult} width={panelWidth} />
          ))}
        </div>
      )}
    </div>
  );
}
