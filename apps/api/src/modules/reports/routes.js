import { Router } from 'express';
import { debtorsQuery, hasPermission, revenueQuery, turnaroundQuery } from '@afyazuri/shared';
import { toCsv } from '../../lib/csv.js';
import { forbidden } from '../../lib/errors.js';
import { requestMeta, validate } from '../../lib/http.js';
import { actorOf, requirePermission } from '../../middleware/auth.js';
import { recordAudit } from '../audit/service.js';
import { REVENUE_CSV, debtorAgeing, debtorsCsv, revenueReport } from './financial.js';
import { imagingTatCsv, imagingTurnaround, labTatCsv, labTurnaround } from './turnaround.js';

/**
 * Financial reports. Viewing needs reports.financial.read; a CSV download also needs
 * reports.export and is written to the audit log (the debtor list names patients).
 * @param {import('../../app.js').Deps} deps
 */
export function reportRoutes(deps) {
  const r = Router();
  const read = requirePermission('reports.financial.read');

  const sendCsv = async (req, res, { name, header, rows, entityType, metadata }) => {
    if (!hasPermission(req.auth.grants, 'reports.export', { facilityId: req.auth.facilityId }))
      throw forbidden('You do not have permission to export reports', { required: ['reports.export'] });
    await recordAudit(deps.db, actorOf(req), requestMeta(req), {
      action: 'export',
      entityType,
      metadata: { ...metadata, rows: rows.length },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(toCsv(header, rows));
  };

  r.get('/reports/revenue', read, validate({ query: revenueQuery }), async (req, res) => {
    const q = req.valid.query;
    const report = await revenueReport(deps, req.auth, q);
    if (q.format !== 'csv') return res.json(report);
    const [header, rows] = REVENUE_CSV[q.table](report);
    return sendCsv(req, res, {
      name: `revenue-${q.table}-${q.from}-to-${q.to}.csv`,
      header,
      rows,
      entityType: 'revenue_report',
      metadata: { from: q.from, to: q.to, table: q.table },
    });
  });

  r.get('/reports/debtors', read, validate({ query: debtorsQuery }), async (req, res) => {
    const q = req.valid.query;
    const report = await debtorAgeing(deps, req.auth, q);
    if (q.format !== 'csv') return res.json(report);
    const [header, rows] = debtorsCsv(report);
    return sendCsv(req, res, {
      name: `debtors-${report.asOf}${q.bucket ? `-${q.bucket}` : ''}.csv`,
      header,
      rows,
      entityType: 'debtor_report',
      metadata: { asOf: report.asOf, bucket: q.bucket ?? null },
    });
  });

  // Turnaround: operational report readers, and each department's own leads.
  r.get(
    '/reports/turnaround',
    requirePermission(['reports.operational.read', 'lab.results.verify', 'imaging.report']),
    validate({ query: turnaroundQuery }),
    async (req, res) => {
      const q = req.valid.query;
      const lead = q.kind === 'lab' ? 'lab.results.verify' : 'imaging.report';
      const scope = { facilityId: req.auth.facilityId };
      if (![lead, 'reports.operational.read'].some((p) => hasPermission(req.auth.grants, p, scope)))
        throw forbidden('You cannot see turnaround times for this department', { required: [lead] });
      const report =
        q.kind === 'lab' ? await labTurnaround(deps, req.auth, q) : await imagingTurnaround(deps, req.auth, q);
      if (q.format !== 'csv') return res.json(report);
      const [header, rows] = q.kind === 'lab' ? labTatCsv(report) : imagingTatCsv(report);
      return sendCsv(req, res, {
        name: `turnaround-${q.kind}-${q.from}-to-${q.to}.csv`,
        header,
        rows,
        entityType: 'turnaround_report',
        metadata: { kind: q.kind, from: q.from, to: q.to },
      });
    },
  );
  return r;
}
