'use strict';
/**
 * Village (Umudugudu) module - administrative level between Akagali (cell) and Isibo.
 *
 * Storage: villages are ums_admin_units rows (level 'village') mirrored from the legacy table ums_village, which the
 * legacy pages and foreign keys use (village_code). Isibo -> village is ums_isibo.isibo_village_code.
 *
 * Who may do what (sections 7-8, rules VIL-07 / VIL-12 / VIL-14):
 *   SystemAdmin (platform admin): read every village, act directly, decide requests (not their own).
 *   Akagari / Sector / District: read villages inside their jurisdiction (full: isibos, statistics, reports, history).
 *     Akagari leaders submit change requests for their own cell; they do not change villages directly.
 *   Isibo leader, village-level roles (Admin, committees): basic information about their own village only, and only
 *     their own isibo. No new Village Leader powers until OD-03 is decided.
 *   Families: no access.
 * Statistics are aggregates only (no personal data).
 */
const express = require('express');
const { isWithin, HOUSEHOLDS_IN_UNIT } = require('../lib/auth');
const { pool, tx, one } = require('./db');
const { h, validate, forbidden, notFound, bad, conflict, requireRole, audit } = require('./http');

const router = express.Router();
const OVERSIGHT = ['Akagari', 'Sector', 'District'];
const OWN_VILLAGE = ['Isibo', 'Admin', 'Imibereho', 'Iterambere', 'Umutekano'];
const STATUSES = ['active', 'inactive', 'archived'];
const UNAVAILABLE = 'not available: module not implemented yet';
/** ids from URLs and bodies: whole numbers only, anything else matches nothing */
const toId = (x) => (/^\d{1,9}$/.test(String(x)) ? Number(x) : 0);

/* ------------------------------------------------------------------ reading helpers */
const VILLAGE_SELECT = `SELECT v.unit_id AS id, 'VIL' AS type_code, v.name, v.official_code, v.code AS legacy_code, v.description,
    v.status, v.effective_from, v.effective_to, v.created_at, v.updated_at, v.created_by, v.updated_by,
    c.unit_id AS cell_id, c.name AS cell_name, c.status AS cell_status,
    (SELECT count(*)::int FROM ums_admin_units i WHERE i.parent_id = v.unit_id AND i.level = 'isibo' AND i.status = 'active') AS active_isibos
  FROM ums_admin_units v LEFT JOIN ums_admin_units c ON c.unit_id = v.parent_id AND c.level = 'cell'
  WHERE v.level = 'village'`;

const unitOf = (q, id, level, lock = false) => one(q,
  `SELECT * FROM ums_admin_units WHERE unit_id = $1 AND level = $2${lock ? ' FOR UPDATE' : ''}`, [toId(id), level]);

/** 'full' | 'basic' | null */
async function accessLevel(user, villageId) {
  if (user.role === 'SystemAdmin') return 'full';
  if (OVERSIGHT.includes(user.role) && await isWithin(villageId, user.unitId)) return 'full';
  if (OWN_VILLAGE.includes(user.role) && await isWithin(user.unitId, villageId)) return 'basic';
  return null;
}
async function readableVillage(req, id) {
  const v = await one(pool, `${VILLAGE_SELECT} AND v.unit_id = $1`, [toId(id)]);
  if (!v) throw notFound('Village');
  const level = await accessLevel(req.user, v.id);
  if (!level) { await audit(req, 'village.access_denied', 'village', v.id, null, v.id); throw notFound('Village'); }
  return { v, level };
}
async function requireFull(req, v, level) {
  if (level === 'full') return;
  await audit(req, 'village.access_denied', 'village', v.id, { path: req.path }, v.id);
  throw forbidden('Village statistics and administration are not available to your role');
}

async function history(q, unitId, event, f) {
  await q.query(`INSERT INTO ums_unit_history (unit_id, event, changes, old_parent_id, new_parent_id, reason, request_id, related_unit_id, actor_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [unitId, event, f.changes ? JSON.stringify(f.changes) : null, f.oldParent ?? null,
    f.newParent ?? null, f.reason ?? null, f.requestId ?? null, f.related ?? null, f.actor ?? null]);
}

/* ------------------------------------------------------------------ operations (direct or by approved request) */
const SCHEMAS = {
  create_village: {
    name: { type: 'string', required: true, max: 100 }, cell_id: { type: 'int', required: true },
    official_code: { type: 'string', max: 30, pattern: /^[A-Za-z0-9._\/-]+$/, message: 'letters, digits . _ / - only' },
    description: { type: 'string', max: 2000 }, effective_from: { type: 'date' }, split_from_id: { type: 'int' } },
  update_village: {
    name: { type: 'string', max: 100 }, official_code: { type: 'string', max: 30, pattern: /^[A-Za-z0-9._\/-]+$/, message: 'letters, digits . _ / - only' },
    description: { type: 'string', max: 2000 } },
  village_status: { status: { type: 'enum', required: true, values: STATUSES } },
  transfer_village: { cell_id: { type: 'int', required: true } },
  transfer_isibo: { village_id: { type: 'int', required: true } },
  merge_village: { into_village_id: { type: 'int', required: true } },
};

async function nameTaken(q, cellId, name, exceptId) {
  return one(q, `SELECT unit_id FROM ums_admin_units WHERE level = 'village' AND parent_id = $1 AND lower(name) = lower($2)
    AND status <> 'archived' AND unit_id <> $3`, [cellId, name, exceptId || 0]);
}
async function codeTaken(q, code, exceptId) {
  return one(q, `SELECT unit_id FROM ums_admin_units WHERE level = 'village' AND official_code = $1 AND unit_id <> $2`, [code, exceptId || 0]);
}

const OPS = {
  async create_village(q, ctx, p) {
    if (!p.name.trim()) throw bad('Village name is required', { name: 'required' });
    const cell = await unitOf(q, p.cell_id, 'cell');
    if (!cell) throw bad('Parent Akagali not found', { cell_id: 'not a cell' });                       // VIL-01
    if (cell.status !== 'active') throw conflict('The parent Akagali is not active');                    // VIL-03
    const dup = await nameTaken(q, cell.unit_id, p.name);
    if (dup) throw conflict(`A village named "${p.name}" already exists in this Akagali (village ${dup.unit_id})`);
    if (p.official_code && await codeTaken(q, p.official_code)) throw conflict(`Official code ${p.official_code} is already used`); // VIL-06
    let split = null;
    if (p.split_from_id) {
      split = await unitOf(q, p.split_from_id, 'village');
      if (!split) throw bad('Village to split from not found', { split_from_id: 'not a village' });
    }
    let code;
    do { code = Number((await one(q, `SELECT nextval('ums_village_code_seq') AS n`)).n); }
    while (await one(q, 'SELECT 1 FROM ums_village WHERE village_code = $1', [code]));
    await q.query('INSERT INTO ums_village (village_code, cell_code, village_name) VALUES ($1, $2, $3)', [code, cell.code, p.name.trim()]);
    const v = await one(q, `UPDATE ums_admin_units SET official_code = $2, description = $3, effective_from = COALESCE($4::date, CURRENT_DATE),
        created_by = $5, updated_by = $5, updated_at = now() WHERE level = 'village' AND code = $1 RETURNING unit_id`,
    [code, p.official_code || null, p.description || null, p.effective_from || null, ctx.actor]);
    await history(q, v.unit_id, 'created', { newParent: cell.unit_id, reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor,
      changes: { name: { to: p.name.trim() }, official_code: { to: p.official_code || null } } });
    if (split) {
      await history(q, v.unit_id, 'split_from', { related: split.unit_id, reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
      await history(q, split.unit_id, 'split_from', { related: v.unit_id, reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor,
        changes: { split_into: { to: v.unit_id } } });
    }
    return { village_id: v.unit_id, legacy_code: code, cell_id: cell.unit_id };
  },

  async update_village(q, ctx, p, village) {
    if (village.status === 'archived') throw conflict('An archived village cannot be changed');
    const changes = {};
    if (p.name !== undefined && p.name.trim() !== village.name) {
      if (!p.name.trim()) throw bad('Village name is required', { name: 'required' });
      const dup = await nameTaken(q, village.parent_id, p.name, village.unit_id);
      if (dup) throw conflict(`A village named "${p.name}" already exists in this Akagali (village ${dup.unit_id})`);
      changes.name = { from: village.name, to: p.name.trim() };
    }
    if (p.official_code !== undefined && p.official_code !== village.official_code) {
      if (await codeTaken(q, p.official_code, village.unit_id)) throw conflict(`Official code ${p.official_code} is already used`);
      changes.official_code = { from: village.official_code, to: p.official_code };
    }
    if (p.description !== undefined && p.description !== village.description) changes.description = { from: village.description, to: p.description };
    if (!Object.keys(changes).length) throw bad('Nothing to change');
    if ((changes.name || changes.official_code) && !ctx.reason) throw bad('A reason is required to rename a village or change its code', { reason: 'required' });
    if (changes.name) await q.query('UPDATE ums_village SET village_name = $2 WHERE village_code = $1', [village.code, changes.name.to]);
    await q.query(`UPDATE ums_admin_units SET official_code = COALESCE($2, official_code), description = COALESCE($3, description),
        updated_by = $4, updated_at = now() WHERE unit_id = $1`,
    [village.unit_id, changes.official_code ? changes.official_code.to : null, changes.description ? changes.description.to : null, ctx.actor]);
    await history(q, village.unit_id, changes.name ? 'renamed' : 'updated', { changes, reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    return { village_id: village.unit_id, changed: Object.keys(changes) };
  },

  async village_status(q, ctx, p, village) {
    if (!ctx.reason) throw bad('A reason is required to change status', { reason: 'required' });
    if (p.status === village.status) throw bad(`The village is already ${p.status}`);
    if (village.status === 'archived') throw conflict('An archived village cannot be reactivated');   // history is final
    const checks = { open_cases: UNAVAILABLE };
    if (p.status === 'active') {
      const cell = await one(q, 'SELECT status FROM ums_admin_units WHERE unit_id = $1', [village.parent_id]);
      if (!cell || cell.status !== 'active') throw conflict('The parent Akagali is not active');            // VIL-03
    } else {
      // VIL-02 / VIL-10: never leave active children without a valid parent
      checks.active_isibos = Number((await one(q, `SELECT count(*) n FROM ums_admin_units WHERE parent_id = $1 AND level = 'isibo' AND status = 'active'`, [village.unit_id])).n);
      checks.households = Number((await one(q, `SELECT count(*) n FROM (${HOUSEHOLDS_IN_UNIT}) hh`, [village.unit_id])).n);
      checks.active_staff = Number((await one(q, `SELECT count(*) n FROM ums_admin a JOIN ums_users u ON u.usr_id = a.adm_user_id
          WHERE a.adm_village_code = $1 AND u.usr_status = 'active'`, [village.code])).n);
      checks.active_positions = Number((await one(q, `SELECT count(*) n FROM ums_leadership_assignments WHERE unit_id = $1 AND status IN ('active', 'pending')`, [village.unit_id])).n);
      const blocking = Object.entries(checks).filter(([, n]) => typeof n === 'number' && n > 0);
      if (blocking.length) {
        throw conflict(`The village still has ${blocking.map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ')}; transfer or close them first`, checks);
      }
    }
    await q.query(`UPDATE ums_admin_units SET status = $2::varchar, effective_to = CASE WHEN $2::varchar = 'archived' THEN CURRENT_DATE ELSE effective_to END,
        updated_by = $3, updated_at = now() WHERE unit_id = $1`, [village.unit_id, p.status, ctx.actor]);
    await history(q, village.unit_id, 'status_changed', { changes: { status: { from: village.status, to: p.status } },
      reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    return { village_id: village.unit_id, status: p.status, checks };
  },

  async transfer_village(q, ctx, p, village) {
    if (!ctx.reason) throw bad('A reason is required for a transfer', { reason: 'required' });
    if (village.status === 'archived') throw conflict('An archived village cannot be transferred');
    const cell = await unitOf(q, p.cell_id, 'cell');
    if (!cell) throw bad('Destination Akagali not found', { cell_id: 'not a cell' });
    if (cell.status !== 'active') throw conflict('The destination Akagali is not active');
    if (cell.unit_id === village.parent_id) throw bad('The village already belongs to this Akagali');
    if (await nameTaken(q, cell.unit_id, village.name, village.unit_id)) throw conflict(`The destination Akagali already has a village named "${village.name}"`);
    // cell officials whose (legacy) jurisdiction is derived from this village would silently move with it
    const anchored = await one(q, `SELECT count(*)::int n FROM ums_admin a JOIN ums_users u ON u.usr_id = a.adm_user_id
        JOIN ums_roles r ON r.roles_id = u.usr_roles_id
       WHERE a.adm_village_code = $1 AND r.roles_name = 'Akagari' AND u.usr_status = 'active'
         AND NOT EXISTS (SELECT 1 FROM ums_leadership_assignments la WHERE la.user_id = u.usr_id AND la.status = 'active')`, [village.code]);
    if (anchored.n) throw conflict(`${anchored.n} Akagali official(s) are registered under this village; record their cell assignment first`);
    await q.query('UPDATE ums_village SET cell_code = $2 WHERE village_code = $1', [village.code, cell.code]);
    await q.query('UPDATE ums_admin_units SET updated_by = $2, updated_at = now() WHERE unit_id = $1', [village.unit_id, ctx.actor]);
    await history(q, village.unit_id, village.parent_id ? 'transferred' : 'reconciled', { oldParent: village.parent_id, newParent: cell.unit_id,
      reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    return { village_id: village.unit_id, from_cell_id: village.parent_id, to_cell_id: cell.unit_id };
  },

  /** moves an isibo to another village; households and the isibo's own leaders follow; residents are not touched */
  async transfer_isibo(q, ctx, p, isibo) {
    if (!ctx.reason) throw bad('A reason is required for a transfer', { reason: 'required' });
    const dest = await unitOf(q, p.village_id, 'village');
    if (!dest) throw bad('Destination village not found', { village_id: 'not a village' });
    if (dest.status !== 'active') throw conflict('The destination village is not active');               // VIL-04
    if (dest.unit_id === isibo.parent_id) throw bad('The isibo already belongs to this village');
    const old = isibo.parent_id ? await one(q, 'SELECT code FROM ums_admin_units WHERE unit_id = $1', [isibo.parent_id]) : null;
    await q.query('UPDATE ums_isibo SET isibo_village_code = $2 WHERE isibo_code = $1', [isibo.code, dest.code]);
    // jurisdiction follows: the households of this isibo, and the isibo leaders' legacy village anchor
    const hh = await q.query(`UPDATE ums_leaders l SET ldr_village_code = $2 FROM ums_users u
       WHERE u.usr_id = l.ldr_used_id AND u.usr_isibo = $1 ${old ? 'AND l.ldr_village_code = $3' : ''} RETURNING l.ldr_leader_id`,
    old ? [isibo.code, dest.code, old.code] : [isibo.code, dest.code]);
    const staff = await q.query(`UPDATE ums_admin a SET adm_village_code = $2 FROM ums_users u JOIN ums_roles r ON r.roles_id = u.usr_roles_id
       WHERE a.adm_user_id = u.usr_id AND u.usr_isibo = $1 AND r.roles_name = 'Isibo' RETURNING a.adm_id`, [isibo.code, dest.code]);
    await q.query('UPDATE ums_admin_units SET updated_by = $2, updated_at = now() WHERE unit_id = $1', [isibo.unit_id, ctx.actor]);
    const changes = { households_moved: hh.rowCount, isibo_staff_moved: staff.rowCount };
    await history(q, isibo.unit_id, isibo.parent_id ? 'transferred' : 'reconciled', { oldParent: isibo.parent_id, newParent: dest.unit_id,
      changes, reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    return { isibo_id: isibo.unit_id, from_village_id: isibo.parent_id, to_village_id: dest.unit_id, ...changes };
  },

  /** restructuring: moves every isibo and household of a village into another village of the same Akagali, then archives it */
  async merge_village(q, ctx, p, village) {
    if (!ctx.reason) throw bad('A reason is required for a merge', { reason: 'required' });
    const into = await unitOf(q, p.into_village_id, 'village', true);
    if (!into || into.unit_id === village.unit_id) throw bad('Choose another village to merge into', { into_village_id: 'invalid' });
    if (into.status !== 'active') throw conflict('The village to merge into is not active');
    if (village.status === 'archived') throw conflict('The village is already archived');
    if (into.parent_id !== village.parent_id) throw bad('Both villages must belong to the same Akagali; transfer one first');
    const positions = await one(q, `SELECT count(*)::int n FROM ums_leadership_assignments WHERE unit_id = $1 AND status IN ('active', 'pending')`, [village.unit_id]);
    const villageStaff = await one(q, `SELECT count(*)::int n FROM ums_admin a JOIN ums_users u ON u.usr_id = a.adm_user_id JOIN ums_roles r ON r.roles_id = u.usr_roles_id
       WHERE a.adm_village_code = $1 AND u.usr_status = 'active' AND r.roles_name <> 'Isibo'`, [village.code]);
    if (positions.n || villageStaff.n) throw conflict('End or move the leadership positions of this village before merging it');
    const isibos = (await q.query(`SELECT * FROM ums_admin_units WHERE parent_id = $1 AND level = 'isibo' ORDER BY unit_id FOR UPDATE`, [village.unit_id])).rows;
    let households = 0;
    for (const i of isibos) households += (await OPS.transfer_isibo(q, { ...ctx, reason: `${ctx.reason} (merge)` }, { village_id: into.unit_id }, i)).households_moved;
    households += (await q.query('UPDATE ums_leaders SET ldr_village_code = $2 WHERE ldr_village_code = $1', [village.code, into.code])).rowCount;
    await q.query(`UPDATE ums_admin_units SET status = 'archived', effective_to = CURRENT_DATE, updated_by = $2, updated_at = now() WHERE unit_id = $1`,
      [village.unit_id, ctx.actor]);
    await history(q, village.unit_id, 'merged_into', { related: into.unit_id, changes: { status: { from: village.status, to: 'archived' } },
      reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    await history(q, into.unit_id, 'absorbed', { related: village.unit_id, changes: { isibos: { to: isibos.length } },
      reason: ctx.reason, requestId: ctx.requestId, actor: ctx.actor });
    return { village_id: village.unit_id, merged_into: into.unit_id, isibos_moved: isibos.length, households_moved: households };
  },
};

/** loads the unit an operation targets (locked) */
async function target(q, type, id) {
  if (type === 'create_village') return null;
  const u = await unitOf(q, id, type === 'transfer_isibo' ? 'isibo' : 'village', true);
  if (!u) throw notFound(type === 'transfer_isibo' ? 'Isibo' : 'Village');
  return u;
}

/** structural changes are serialized, so uniqueness checks (name per cell) cannot race; they are rare and short */
const STRUCTURE_LOCK = 0x554d5356;   // 'UMSV'

/**
 * run an operation in a transaction, then audit it (before/after values, reason, request reference, outcome).
 * hooks.before / hooks.after run inside the same transaction (used to lock and close an approved request).
 */
async function run(req, type, targetId, payload, reason, requestId = null, hooks = {}) {
  const p = validate(payload, SCHEMAS[type]);
  try {
    const result = await tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock($1)', [STRUCTURE_LOCK]);
      if (hooks.before) await hooks.before(q);
      const out = await OPS[type](q, { actor: req.user.userId, reason, requestId }, p, await target(q, type, targetId));
      if (hooks.after) await hooks.after(q, out);
      return out;
    });
    await audit(req, `village.${type}`, type === 'transfer_isibo' ? 'isibo' : 'village', result.village_id || result.isibo_id,
      { payload: p, reason, request_id: requestId, outcome: 'applied', result });
    return result;
  } catch (e) {
    await audit(req, `village.${type}`, type === 'transfer_isibo' ? 'isibo' : 'village', targetId,
      { payload: p, reason, request_id: requestId, outcome: 'rejected', error: e.message });
    if (e.code === 'P0001' && /^UMS:/.test(e.message)) throw conflict(e.message.replace(/^UMS:\s*/, ''));
    throw e;
  }
}

/* ------------------------------------------------------------------ statistics (aggregates only, VIL-13) */
async function villageStats(villageId) {
  const v = await one(pool, 'SELECT code FROM ums_admin_units WHERE unit_id = $1', [villageId]);
  const r = await one(pool, `WITH hh AS (${HOUSEHOLDS_IN_UNIT})
    SELECT (SELECT count(*) FROM ums_admin_units WHERE parent_id = $1 AND level = 'isibo')::int AS isibos_total,
           (SELECT count(*) FROM ums_admin_units WHERE parent_id = $1 AND level = 'isibo' AND status = 'active')::int AS isibos_active,
           (SELECT count(*) FROM hh)::int AS households,
           (SELECT count(*) FROM ums_members m WHERE m.mbr_leader_id IN (SELECT ldr_leader_id FROM hh))::int AS residents_total,
           (SELECT count(*) FROM ums_members m WHERE m.mbr_leader_id IN (SELECT ldr_leader_id FROM hh) AND m.mbr_status = 'active')::int AS residents_active,
           (SELECT count(*) FROM ums_members m WHERE m.mbr_leader_id IN (SELECT ldr_leader_id FROM hh) AND m.mbr_status = 'moved')::int AS residents_moved,
           (SELECT count(*) FROM ums_ibikorwa_doc WHERE ibi_village = $2)::int AS infrastructure_records,
           (SELECT count(*) FROM ums_umuganda WHERE umg_village = $2)::int AS umuganda_sessions,
           (SELECT count(*) FROM ums_leadership_assignments la WHERE la.status = 'active' AND la.unit_id IN
              (SELECT unit_id FROM ums_admin_units WHERE unit_id = $1 OR parent_id = $1))::int AS active_leaders`, [villageId, v.code]);
  return {
    ...r, pending_resident_registrations: null, relocation_requests: null, active_community_projects: null, open_cases: null, resolved_cases: null,
    unavailable: { pending_resident_registrations: UNAVAILABLE, relocation_requests: UNAVAILABLE, active_community_projects: UNAVAILABLE,
      open_cases: UNAVAILABLE, resolved_cases: UNAVAILABLE },
  };
}

/* ------------------------------------------------------------------ routes: reading */
router.get('/villages', h(async (req) => {
  const q = validate(req.query, { cell_id: { type: 'int' }, q: { type: 'string', max: 100 }, status: { type: 'enum', values: STATUSES },
    limit: { type: 'int', min: 1, max: 200, default: 50 }, offset: { type: 'int', min: 0, default: 0 } });
  const params = []; let where = '';
  if (req.user.role === 'SystemAdmin') { /* every village */ } else if (OVERSIGHT.includes(req.user.role)) {
    params.push(req.user.unitId);
    where += ` AND v.unit_id IN (WITH RECURSIVE sub AS (SELECT unit_id FROM ums_admin_units WHERE unit_id = $${params.length}
      UNION ALL SELECT c.unit_id FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id) SELECT unit_id FROM sub)`;
  } else if (OWN_VILLAGE.includes(req.user.role)) {
    params.push(req.user.unitId);
    where += ` AND v.unit_id IN (WITH RECURSIVE up AS (SELECT unit_id, parent_id FROM ums_admin_units WHERE unit_id = $${params.length}
      UNION ALL SELECT u.unit_id, u.parent_id FROM ums_admin_units u JOIN up ON u.unit_id = up.parent_id) SELECT unit_id FROM up)`;
  } else throw forbidden();
  if (q.cell_id) { params.push(q.cell_id); where += ` AND v.parent_id = $${params.length}`; }
  if (q.status) { params.push(q.status); where += ` AND v.status = $${params.length}`; }
  if (q.q) { params.push('%' + q.q.replace(/[\\%_]/g, '\\$&') + '%'); where += ` AND v.name ILIKE $${params.length}`; }
  const total = Number((await one(pool, `SELECT count(*) n FROM (${VILLAGE_SELECT}${where}) x`, params)).n);
  const items = (await pool.query(`${VILLAGE_SELECT}${where} ORDER BY c.name, v.name LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, q.limit, q.offset])).rows;
  return { total, items };
}));

router.get('/villages/unmapped', requireRole('SystemAdmin'), h(async () => (await pool.query('SELECT * FROM ums_unmapped_units ORDER BY level, code')).rows));

router.get('/villages/:id', h(async (req) => {
  const { v, level } = await readableVillage(req, req.params.id);
  return { ...v, access: level };
}));

router.get('/villages/:id/isibos', h(async (req) => {
  const { v, level } = await readableVillage(req, req.params.id);
  const rows = (await pool.query(`SELECT i.unit_id AS id, 'ISI' AS type_code, i.name, i.code AS legacy_code, i.status
      FROM ums_admin_units i WHERE i.parent_id = $1 AND i.level = 'isibo' ORDER BY i.name`, [v.id])).rows;
  if (level === 'full') return rows;
  // basic access: an isibo leader sees their own isibo only; other village-level roles see the list without details
  if (req.user.role === 'Isibo') return rows.filter((i) => i.id === req.user.unitId);
  return rows.map((i) => ({ id: i.id, name: i.name, status: i.status }));
}));

router.get('/villages/:id/statistics', h(async (req) => {
  const { v, level } = await readableVillage(req, req.params.id);
  await requireFull(req, v, level);
  return { village_id: v.id, name: v.name, ...(await villageStats(v.id)) };
}));

router.get('/villages/:id/history', h(async (req) => {
  const { v, level } = await readableVillage(req, req.params.id);
  await requireFull(req, v, level);
  return (await pool.query(`SELECT h.*, u.level, u.name AS unit_name FROM ums_unit_history h JOIN ums_admin_units u ON u.unit_id = h.unit_id
     WHERE h.unit_id = $1 OR h.old_parent_id = $1 OR h.new_parent_id = $1 OR h.related_unit_id = $1 ORDER BY h.at, h.history_id`, [v.id])).rows;
}));

router.get('/villages/:id/reports', h(async (req) => {
  const { v, level } = await readableVillage(req, req.params.id);
  await requireFull(req, v, level);
  const isibos = (await pool.query(`SELECT i.unit_id AS id, i.name, i.status,
      (SELECT count(*) FROM (${HOUSEHOLDS_IN_UNIT.replace(/\$1/g, 'i.unit_id')}) hh)::int AS households,
      (SELECT count(*) FROM ums_members m WHERE m.mbr_leader_id IN (${HOUSEHOLDS_IN_UNIT.replace(/\$1/g, 'i.unit_id')}))::int AS residents
     FROM ums_admin_units i WHERE i.parent_id = $1 AND i.level = 'isibo' ORDER BY i.name`, [v.id])).rows;
  const recent = (await pool.query(`SELECT event, unit_id, changes, old_parent_id, new_parent_id, reason, request_id, at FROM ums_unit_history
     WHERE (unit_id = $1 OR old_parent_id = $1 OR new_parent_id = $1) AND event <> 'baseline' ORDER BY at DESC LIMIT 20`, [v.id])).rows;
  const pending = Number((await one(pool, `SELECT count(*) n FROM ums_unit_change_requests WHERE status = 'pending' AND (target_unit_id = $1
     OR (payload->>'village_id')::int = $1 OR (payload->>'into_village_id')::int = $1)`, [v.id])).n);
  await audit(req, 'village.report_viewed', 'village', v.id, null, v.id);
  return { generated_at: new Date().toISOString(), village: v, statistics: await villageStats(v.id), isibos, recent_changes: recent, pending_requests: pending };
}));

router.get('/cells/:id/villages', h(async (req) => {
  const cell = await unitOf(pool, req.params.id, 'cell');
  if (!cell || !(req.user.role === 'SystemAdmin' || (OVERSIGHT.includes(req.user.role) && await isWithin(cell.unit_id, req.user.unitId)))) throw notFound('Akagali');
  return (await pool.query(`${VILLAGE_SELECT} AND v.parent_id = $1 ORDER BY v.name`, [cell.unit_id])).rows;
}));

router.get('/cells/:id/village-statistics', h(async (req) => {
  const cell = await unitOf(pool, req.params.id, 'cell');
  if (!cell || !(req.user.role === 'SystemAdmin' || (OVERSIGHT.includes(req.user.role) && await isWithin(cell.unit_id, req.user.unitId)))) throw notFound('Akagali');
  const villages = (await pool.query(`SELECT unit_id, name, status FROM ums_admin_units WHERE parent_id = $1 AND level = 'village' ORDER BY name`, [cell.unit_id])).rows;
  const items = [];
  for (const v of villages) items.push({ village_id: v.unit_id, name: v.name, status: v.status, ...(await villageStats(v.unit_id)) });
  const sum = (k) => items.reduce((a, x) => a + (x[k] || 0), 0);
  return { cell_id: cell.unit_id, name: cell.name, villages: items,
    totals: Object.fromEntries(['isibos_total', 'isibos_active', 'households', 'residents_total', 'residents_active', 'residents_moved',
      'infrastructure_records', 'umuganda_sessions', 'active_leaders'].map((k) => [k, sum(k)])) };
}));

/* ------------------------------------------------------------------ routes: direct changes (platform admin) */
const direct = (type, idParam) => [async (req, res, next) => {
  if (req.user.role === 'SystemAdmin') return next();
  await audit(req, `village.${type}`, type === 'transfer_isibo' ? 'isibo' : 'village', idParam ? req.params.id : null, { outcome: 'denied' });
  return next(forbidden(req.user.role === 'Akagari' ? 'Akagali leaders submit a village request instead (POST /village-requests)' : undefined));
}, h(async (req) => {
  const { reason, ...payload } = req.body || {};
  return run(req, type, idParam ? req.params.id : null, payload, typeof reason === 'string' ? reason.trim() || null : null);
})];

router.post('/villages', ...direct('create_village', false));
router.patch('/villages/:id', ...direct('update_village', true));
router.patch('/villages/:id/status', ...direct('village_status', true));
router.post('/villages/:id/transfer', ...direct('transfer_village', true));
router.post('/villages/:id/merge', ...direct('merge_village', true));
router.post('/isibos/:id/transfer', ...direct('transfer_isibo', true));

/* ------------------------------------------------------------------ change requests (Akagali leader -> platform admin) */
/** the requester must have jurisdiction over every unit the request touches */
async function requestScopeOk(user, type, targetId, payload) {
  if (user.role === 'SystemAdmin') return true;
  const ids = [];
  if (type === 'create_village') ids.push(payload.cell_id);
  else ids.push(targetId);
  if (type === 'transfer_isibo') ids.push(payload.village_id);
  if (type === 'merge_village') ids.push(payload.into_village_id);
  for (const id of ids) if (!id || !(await isWithin(toId(id), user.unitId))) return false;
  return true;   // transfer_village: the destination Akagali is decided by the platform admin
}

router.post('/village-requests', h(async (req) => {
  if (!['Akagari', 'SystemAdmin'].includes(req.user.role)) throw forbidden();
  const v = validate(req.body, { type: { type: 'enum', required: true, values: Object.keys(OPS) }, target_id: { type: 'int' },
    payload: { type: 'object', default: {} }, reason: { type: 'string', required: true, max: 2000 } });
  if (v.type !== 'create_village' && !v.target_id) throw bad('target_id is required for this request', { target_id: 'required' });
  const payload = validate(v.payload, SCHEMAS[v.type]);
  if (!(await requestScopeOk(req.user, v.type, v.target_id, payload))) throw forbidden('The request touches units outside your jurisdiction');
  // preflight: run the operation and roll it back, so impossible requests are refused now
  try {
    await tx(async (q) => {
      await OPS[v.type](q, { actor: req.user.userId, reason: v.reason }, payload, await target(q, v.type, v.target_id));
      throw Object.assign(new Error('preflight'), { preflight: true });
    });
  } catch (e) {
    if (!e.preflight) { if (e.code === 'P0001' && /^UMS:/.test(e.message)) throw conflict(e.message.replace(/^UMS:\s*/, '')); throw e; }
  }
  const r = await one(pool, `INSERT INTO ums_unit_change_requests (type, target_unit_id, payload, reason, requested_by, requester_unit_id)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING request_id, status`, [v.type, v.target_id || null, JSON.stringify(payload), v.reason, req.user.userId, req.user.unitId]);
  await audit(req, 'village_request.submit', 'village_request', r.request_id, { type: v.type, target: v.target_id || null, payload, reason: v.reason });
  return r;
}));

router.get('/village-requests', h(async (req) => {
  const q = validate(req.query, { status: { type: 'enum', values: ['pending', 'applied', 'rejected', 'cancelled', 'failed'] } });
  if (!['Akagari', 'Sector', 'District', 'SystemAdmin'].includes(req.user.role)) throw forbidden();
  const params = []; let where = 'TRUE';
  if (req.user.role !== 'SystemAdmin') {
    params.push(req.user.userId, req.user.unitId);
    where = `(r.requested_by = $1 OR r.requester_unit_id IN (WITH RECURSIVE sub AS (SELECT unit_id FROM ums_admin_units WHERE unit_id = $2
      UNION ALL SELECT c.unit_id FROM ums_admin_units c JOIN sub ON c.parent_id = sub.unit_id) SELECT unit_id FROM sub))`;
  }
  if (q.status) { params.push(q.status); where += ` AND r.status = $${params.length}`; }
  return (await pool.query(`SELECT r.* FROM ums_unit_change_requests r WHERE ${where} ORDER BY r.requested_at DESC`, params)).rows;
}));

async function pendingRequest(q, id, lock = false) {
  const r = await one(q, `SELECT * FROM ums_unit_change_requests WHERE request_id = $1${lock ? ' FOR UPDATE' : ''}`, [toId(id)]);
  if (!r) throw notFound('Request');
  if (r.status !== 'pending') throw conflict(`The request is ${r.status}`);
  return r;
}
/** closes a pending request; the status condition makes concurrent decisions safe (only one wins) */
async function closeRequest(id, status, set, params) {
  const r = await one(pool, `UPDATE ums_unit_change_requests SET status = '${status}', decided_at = now()${set}
     WHERE request_id = $1 AND status = 'pending' RETURNING request_id`, [id, ...params]);
  if (!r) throw conflict('The request was already decided');
}

router.post('/village-requests/:id/approve', requireRole('SystemAdmin'), h(async (req) => {
  const v = validate(req.body, { note: { type: 'string', required: true, max: 2000 } });
  const r = await pendingRequest(pool, req.params.id);
  if (r.requested_by === req.user.userId) throw forbidden('A request must be decided by someone other than the requester');
  // the request row is locked and re-checked inside the transaction that applies it: it cannot be applied twice
  const result = await run(req, r.type, r.target_unit_id, r.payload, r.reason, r.request_id, {
    before: (q) => pendingRequest(q, r.request_id, true),
    after: (q, out) => q.query(`UPDATE ums_unit_change_requests SET status = 'applied', decided_by = $2, decided_at = now(), decision_note = $3,
        result = $4 WHERE request_id = $1`, [r.request_id, req.user.userId, v.note, JSON.stringify(out)]),
  });
  await audit(req, 'village_request.approve', 'village_request', r.request_id, { note: v.note, result });
  return { request_id: r.request_id, status: 'applied', result };
}));

router.post('/village-requests/:id/reject', requireRole('SystemAdmin'), h(async (req) => {
  const v = validate(req.body, { note: { type: 'string', required: true, max: 2000 } });
  const r = await pendingRequest(pool, req.params.id);
  await closeRequest(r.request_id, 'rejected', ', decided_by = $2, decision_note = $3', [req.user.userId, v.note]);
  await audit(req, 'village_request.reject', 'village_request', r.request_id, v);
  return { request_id: r.request_id, status: 'rejected' };
}));

router.post('/village-requests/:id/cancel', h(async (req) => {
  const r = await pendingRequest(pool, req.params.id);
  if (r.requested_by !== req.user.userId) throw forbidden('Only the requester can cancel a request');
  await closeRequest(r.request_id, 'cancelled', '', []);
  await audit(req, 'village_request.cancel', 'village_request', r.request_id, null);
  return { request_id: r.request_id, status: 'cancelled' };
}));

/* ------------------------------------------------------------------ settings (OD-03) */
const SETTING_RULES = { 'od03.village_leader_enabled': (x) => typeof x === 'boolean' };
router.get('/settings', requireRole('SystemAdmin'), h(async () => (await pool.query('SELECT * FROM ums_settings ORDER BY key')).rows));
router.put('/settings/:key', requireRole('SystemAdmin'), h(async (req) => {
  const rule = SETTING_RULES[req.params.key];
  if (!rule) throw notFound('Setting');
  const v = validate(req.body, { reason: { type: 'string', required: true, max: 2000 } });
  if (!rule(req.body.value)) throw bad('Invalid value', { value: 'invalid' });
  const old = await one(pool, 'SELECT value FROM ums_settings WHERE key = $1', [req.params.key]);
  await pool.query('UPDATE ums_settings SET value = $2, updated_by = $3, updated_at = now() WHERE key = $1',
    [req.params.key, JSON.stringify(req.body.value), req.user.userId]);
  await audit(req, 'setting.change', 'setting', req.params.key, { from: old && old.value, to: req.body.value, reason: v.reason });
  return { key: req.params.key, value: req.body.value };
}));

module.exports = router;
module.exports.villageStats = villageStats;
