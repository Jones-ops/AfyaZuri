import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { formatKES } from '@afyazuri/shared';
import { api } from '../../api.js';
import { Can } from '../../auth.jsx';
import { Alert, ErrorMessage, Spinner } from '../ui.jsx';

const KIND = { bed: 'Bed', nursing: 'Nursing', doctor: 'Doctor' };

/** The admission's running bill: charges so far, deposits, and the days charged. */
export default function AdmissionBill({ admissionId }) {
  const q = useQuery({
    queryKey: ['ipd', 'billing', admissionId],
    queryFn: () => api.get(`/ipd/admissions/${admissionId}/billing`),
  });
  if (q.isPending) return <Spinner rows={2} />;
  if (q.error) return <ErrorMessage error={q.error} />;
  const { bill, days } = q.data;
  if (!bill) return null;
  const byDate = days.reduce((m, d) => ({ ...m, [d.date]: [...(m[d.date] ?? []), d] }), {});
  const rows = [
    ['Charges so far', bill.total],
    ...(bill.payerAmount !== '0.00' ? [['Covered by the scheme', bill.payerAmount]] : []),
    ['Patient’s share', bill.patientAmount],
    ['Paid', bill.paid],
    ...(bill.deposits !== '0.00' ? [['of which deposits', bill.deposits]] : []),
  ];
  return (
    <section className="card space-y-3 p-4 text-sm lg:col-span-2" aria-label="Inpatient bill">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Bill {bill.billNumber}</h2>
        <Can perm="billing.read">
          <Link to={`/billing/bills/${bill.id}`} className="btn-secondary min-h-9">
            Open bill · take deposit
          </Link>
        </Can>
      </div>
      {bill.aheadOfDeposit && (
        <Alert kind="warn">Charges have passed the deposit: the patient owes {formatKES(bill.balance)}.</Alert>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-slate-500">{label}</dt>
            <dd className="font-semibold tabular-nums">{formatKES(value)}</dd>
          </div>
        ))}
      </dl>
      <p className="tabular-nums">
        {bill.credit !== '0.00' ? (
          <>
            In credit <strong>{formatKES(bill.credit)}</strong>
          </>
        ) : (
          <>
            Balance <strong>{formatKES(bill.balance)}</strong>
          </>
        )}
      </p>
      {days.length > 0 && (
        <details>
          <summary className="cursor-pointer text-teal-800">Daily charges ({Object.keys(byDate).length} days)</summary>
          <table className="mt-2 w-full tabular-nums">
            <thead className="text-left text-xs text-slate-500">
              <tr>
                <th className="py-1">Day</th>
                <th>Ward</th>
                {Object.values(KIND).map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(byDate).map(([date, ds]) => (
                <tr key={date} className="border-t border-slate-100">
                  <td className="py-1">{date}</td>
                  <td>{ds.find((d) => d.kind === 'bed')?.ward ?? ds[0].ward}</td>
                  {Object.keys(KIND).map((k) => {
                    const d = ds.find((x) => x.kind === k);
                    return (
                      <td key={k} className={d?.voided ? 'text-slate-400 line-through' : ''}>
                        {d?.amount ? formatKES(d.amount) : '–'}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}
