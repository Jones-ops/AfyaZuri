import { Router } from 'express';
import { z } from 'zod';
import {
  admissionsQuery,
  admitBody,
  bedStateBody,
  idParams,
  marBody,
  marQuery,
  transferBody,
  voidBody,
} from '@afyazuri/shared';
import { requestMeta, validate } from '../../lib/http.js';
import { requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import * as billing from './billing.js';
import * as mar from './mar.js';
import * as svc from './service.js';

const boardQuery = z.object({ wardId: z.string().uuid().optional() });

/** @param {import('../../app.js').Deps} deps */
export function ipdRoutes(deps) {
  const r = Router();
  const m = requestMeta;

  r.get('/ipd/beds', requirePermission(['ipd.read', 'ipd.admit']), validate({ query: boardQuery }), async (req, res) =>
    res.json({ data: await svc.bedBoard(deps, req.auth, req.valid.query) }),
  );
  r.post(
    '/ipd/beds/:id/status',
    requirePermission('ipd.beds.manage'),
    idempotent(deps.db, { required: true }),
    validate({ params: idParams, body: bedStateBody }),
    async (req, res) => res.json(await svc.setBedStatus(deps, req.auth, req.valid.params.id, req.valid.body, m(req))),
  );

  r.get('/ipd/admissions', requirePermission('ipd.read'), validate({ query: admissionsQuery }), async (req, res) =>
    res.json({ data: await svc.listAdmissions(deps, req.auth, req.valid.query) }),
  );
  r.post(
    '/ipd/admissions',
    requirePermission('ipd.admit'),
    idempotent(deps.db, { required: true }),
    validate({ body: admitBody }),
    async (req, res) => res.status(201).json(await svc.admit(deps, req.auth, req.valid.body, m(req))),
  );
  r.get(
    '/ipd/admissions/:id',
    requirePermission(['ipd.read', 'ipd.admit']),
    validate({ params: idParams }),
    async (req, res) => res.json(await svc.getAdmission(deps, req.auth, req.valid.params.id)),
  );
  r.post(
    '/ipd/admissions/:id/transfer',
    requirePermission('ipd.transfer'),
    idempotent(deps.db, { required: true }),
    validate({ params: idParams, body: transferBody }),
    async (req, res) => res.json(await svc.transfer(deps, req.auth, req.valid.params.id, req.valid.body, m(req))),
  );

  // Money: running bill, deposits and the days charged
  r.get(
    '/ipd/admissions/:id/billing',
    requirePermission(['billing.read', 'ipd.read']),
    validate({ params: idParams }),
    async (req, res) => res.json(await billing.admissionBilling(deps, req.auth, req.valid.params.id)),
  );

  // Medication administration record
  r.get(
    '/ipd/admissions/:id/mar',
    requirePermission(['ipd.read', 'emr.read']),
    validate({ params: idParams, query: marQuery }),
    async (req, res) => res.json(await mar.getMar(deps, req.auth, req.valid.params.id, req.valid.query.date)),
  );
  r.post(
    '/ipd/admissions/:id/mar',
    requirePermission('ipd.mar.write'),
    idempotent(deps.db, { required: true }),
    validate({ params: idParams, body: marBody }),
    async (req, res) =>
      res.status(201).json(await mar.recordDose(deps, req.auth, req.valid.params.id, req.valid.body, m(req))),
  );
  r.post(
    '/ipd/mar/:id/void',
    requirePermission('ipd.mar.write'),
    idempotent(deps.db, { required: true }),
    validate({ params: idParams, body: voidBody }),
    async (req, res) =>
      res.json(await mar.voidDose(deps, req.auth, req.valid.params.id, req.valid.body.reason, m(req))),
  );
  return r;
}
