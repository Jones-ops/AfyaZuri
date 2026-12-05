import { useQuery } from '@tanstack/react-query';
import { api } from '../../api.js';
import { ErrorMessage, Spinner } from '../ui.jsx';

/** Choose a free bed on one ward, or on any ward when no ward is given. */
export function BedPicker({ wardId, value, onChange, sex, includeReservedFor }) {
  const board = useQuery({ queryKey: ['ipd', 'beds'], queryFn: () => api.get('/ipd/beds') });
  if (board.isPending) return <Spinner rows={1} />;
  if (board.error) return <ErrorMessage error={board.error} />;
  const wards = board.data.data.filter(
    (w) => (!wardId || w.id === wardId) && (!sex || w.gender === 'mixed' || w.gender === sex),
  );
  const options = wards.flatMap((w) =>
    w.beds
      .filter((b) => b.status === 'available' || (b.status === 'reserved' && b.reservedFor?.mrn === includeReservedFor))
      .map((b) => ({
        value: `${w.id}|${b.id}`,
        text: `${w.name} · ${b.label}${b.status === 'reserved' ? ' (held for this patient)' : ''}`,
      })),
  );
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Ward and bed">
      <option value="">{options.length ? 'Choose a bed…' : 'No free beds'}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.text}
        </option>
      ))}
    </select>
  );
}
