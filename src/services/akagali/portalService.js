'use strict';
/**
 * Akagali Leader portal: READ-ONLY, aggregated view of the Umudugudu units of the leader's own Akagali (cell).
 *
 * It reads the same registry the Umudugudu portal uses (ums_leaders = households, ums_members = residents, ums_umuganda,
 * ums_ibikorwa_doc, ums_igiceri / ums_isuku / ums_umutekano ...). Nothing is copied.
 *
 * Jurisdiction: the cells come ONLY from the actor's own AKAGALI grants of `akagali.portal` (never from the request).
 * Every query below is joined to ums_village with `v.cell_code = ANY($1)`, so an id that belongs to another Akagali
 * simply matches nothing (404). Personal data stays protected: National IDs are masked, no date of birth / phone / email
 * of residents is returned, and there is no write path in this file.
 */
const { pool } = require('../../db');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { forbidden, notFound } = require('../../lib/http');
const { maskNid } = require('../../lib/pii');
const notifications = require('../notificationService');

/** The Akagali (cell codes) this actor leads. */
function cellsOf(actor) {
  const ids = [...new Set(actor.grantsFor(P.AKAGALI_PORTAL).filter((g) => g.scopeType === SCOPE.AKAGALI).map((g) => g.scopeId))];
  if (!ids.length) throw forbidden('This portal is for Akagali Leaders');
  return ids;
}

const HOUSEHOLDS = `FROM ums_leaders l
  JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[])
  LEFT JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
  LEFT JOIN ums_isibo i ON i.isibo_code = hu.usr_isibo`;
const MEMBERS = `FROM ums_members m
  JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id
  JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[])
  LEFT JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
  LEFT JOIN ums_isibo i ON i.isibo_code = hu.usr_isibo`;
const NID16 = `coalesce(m.mbr_nid COLLATE "C" ~ '^[0-9]{16}$', false)`;
const AGE = `date_part('year', age(m.mbr_dob))`;
const toInt = (x) => (x === null || x === undefined ? 0 : Number(x));
const num = (s) => { const n = parseInt(String(s).replace(/[^0-9-]/g, ''), 10); return Number.isFinite(n) ? n : 0; };

/** Query builder: positional params with $1 = the cells. */
function q(cells) {
  const params = [cells];
  return { params, add: (val) => { params.push(val); return `$${params.length}`; } };
}

/** 404 unless the village lies in the actor's Akagali. */
async function villageOf(cells, code) {
  const r = (await pool.query(
    `SELECT v.village_code, v.village_name, v.cell_code, c.c_cell_name FROM ums_village v JOIN ums_cell c ON c.c_cell_code = v.cell_code
      WHERE v.village_code = $2 AND v.cell_code = ANY($1::int[])`, [cells, code])).rows[0];
  if (!r) throw notFound('Umudugudu not found');
  return r;
}

async function structure(actor) {
  const cells = cellsOf(actor);
  const rows = (await pool.query(
    `SELECT c.c_cell_code, c.c_cell_name, v.village_code, v.village_name FROM ums_cell c LEFT JOIN ums_village v ON v.cell_code = c.c_cell_code
      WHERE c.c_cell_code = ANY($1::int[]) ORDER BY c.c_cell_name, v.village_name`, [cells])).rows;
  return {
    akagali: [...new Map(rows.map((r) => [r.c_cell_code, { code: r.c_cell_code, name: r.c_cell_name }])).values()],
    villages: rows.filter((r) => r.village_code != null).map((r) => ({ code: r.village_code, name: r.village_name, akagali_code: r.c_cell_code })) };
}

/* ------------------------------------------------------------------ contributions (legacy payment tables) */
const PAID = `SELECT 'igiceri' AS type, igiceri_leader_id AS leader, igiceri_year AS yr, cardinality(string_to_array(coalesce(igiceri_months, ''), ',')) AS months FROM ums_igiceri
  UNION ALL SELECT 'isuku', isuku_leader_id, isuku_year, cardinality(string_to_array(coalesce(isuku_months, ''), ',')) FROM ums_isuku
  UNION ALL SELECT 'umutekano', umt_leader_id, umt_year, cardinality(string_to_array(coalesce(umt_months, ''), ',')) FROM ums_umutekano`;

async function contributions(actor, { village, year } = {}) {
  const cells = cellsOf(actor);
  if (village !== undefined) await villageOf(cells, village);
  const y = year || new Date().getFullYear();
  const f = q(cells);
  const vf = village !== undefined ? `AND v.village_code = ${f.add(village)}` : '';
  const yp = f.add(y);
  const paid = (await pool.query(
    `SELECT v.village_code, v.village_name, p.type, count(DISTINCT p.leader)::int AS households_paid, coalesce(sum(p.months), 0)::int AS months
       FROM (${PAID}) p JOIN ums_leaders l ON l.ldr_leader_id = p.leader
       JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[])
      WHERE p.yr = ${yp} ${vf} GROUP BY v.village_code, v.village_name, p.type`, f.params)).rows;
  const households = (await pool.query(
    `SELECT v.village_code, v.village_name, count(l.ldr_leader_id)::int AS households FROM ums_village v
       LEFT JOIN ums_leaders l ON l.ldr_village_code = v.village_code WHERE v.cell_code = ANY($1::int[]) ${village !== undefined ? 'AND v.village_code = $2' : ''}
      GROUP BY v.village_code, v.village_name ORDER BY v.village_name`, village !== undefined ? [cells, village] : [cells])).rows;
  const by_village = households.map((h) => {
    const row = { village_code: h.village_code, village_name: h.village_name, households: h.households };
    for (const t of ['igiceri', 'isuku', 'umutekano']) {
      const p = paid.find((x) => x.village_code === h.village_code && x.type === t);
      row[t] = { households_paid: p ? p.households_paid : 0, months_paid: p ? p.months : 0 };
    }
    return row;
  });
  const g = q(cells);
  const gv = village !== undefined ? `AND v.village_code = ${g.add(village)}` : '';
  const payments = (await pool.query(
    `SELECT t.trs_title AS title, lower(t.trs_status) AS status, count(*)::int AS count, coalesce(sum(t.trs_amount), 0)::float AS amount
       FROM ums_transactions t JOIN ums_leaders l ON l.ldr_leader_id = t.trs_leader_id
       JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[])
      WHERE true ${gv} GROUP BY t.trs_title, lower(t.trs_status) ORDER BY t.trs_title, status`, g.params)).rows;
  const years = (await pool.query(`SELECT DISTINCT yr FROM (${PAID}) p WHERE yr IS NOT NULL ORDER BY yr DESC`)).rows.map((r) => r.yr);
  const totals = { igiceri: 0, isuku: 0, umutekano: 0 };
  for (const b of by_village) for (const t of Object.keys(totals)) totals[t] += b[t].households_paid;
  return { year: y, years: years.length ? years : [y], by_village, totals_households_paid: totals,
    payments, collected_rwf: payments.filter((p) => p.status === 'success').reduce((a, p) => a + p.amount, 0) };
}

/* ------------------------------------------------------------------ dashboard */
async function pendingDuplicates(cells, village) {
  const f = q(cells);
  const vf = village !== undefined ? `AND l.ldr_village_code = ${f.add(village)}` : '';
  return (await pool.query(
    `SELECT count(*)::int AS n FROM ums_identity_duplicates d WHERE d.decision IS NULL AND EXISTS (
       SELECT 1 FROM unnest(d.households) hh JOIN ums_leaders l ON l.ldr_leader_id = hh JOIN ums_village v ON v.village_code = l.ldr_village_code
        WHERE v.cell_code = ANY($1::int[]) ${vf})`, f.params)).rows[0].n;
}

async function dashboard(actor, { village } = {}) {
  const cells = cellsOf(actor);
  if (village !== undefined) await villageOf(cells, village);
  const f = () => { const b = q(cells); return { ...b, vf: (col) => (village !== undefined ? `AND ${col} = ${b.add(village)}` : '') }; };
  const run = async (sql, build) => { const b = f(); const r = await pool.query(sql(b), b.params); return build ? build(r.rows) : r.rows; };

  const [units, leaders, households, residents, umuganda, announcements, relocations, dup, recent, contrib, unread, vil] = await Promise.all([
    run((b) => `SELECT count(DISTINCT v.village_code)::int AS villages, count(i.isibo_code)::int AS isibo FROM ums_village v
        LEFT JOIN ums_isibo i ON i.isibo_village_code = v.village_code WHERE v.cell_code = ANY($1::int[]) ${b.vf('v.village_code')}`, (r) => r[0]),
    run((b) => `SELECT count(DISTINCT la.user_id)::int AS total, count(DISTINCT v.village_code)::int AS villages_with_leader,
        count(DISTINCT la.assignment_id) FILTER (WHERE la.verified_at IS NULL)::int AS unverified
        FROM ums_leadership_assignments la JOIN ums_admin_units au ON au.unit_id = la.unit_id AND au.level = 'village'
        JOIN ums_village v ON v.village_code = au.code AND v.cell_code = ANY($1::int[])
       WHERE la.status = 'active' AND la.position = 'Admin' ${b.vf('v.village_code')}`, (r) => r[0]),
    run((b) => `SELECT count(*)::int AS total ${HOUSEHOLDS} WHERE true ${b.vf('v.village_code')}`, (r) => r[0].total),
    run((b) => `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE m.mbr_gender = 'male')::int AS male, count(*) FILTER (WHERE m.mbr_gender = 'female')::int AS female,
        count(*) FILTER (WHERE ${AGE} < 18)::int AS children, count(*) FILTER (WHERE ${AGE} BETWEEN 18 AND 59)::int AS adults,
        count(*) FILTER (WHERE ${AGE} >= 60)::int AS elderly,
        count(*) FILTER (WHERE ${NID16})::int AS with_id, count(*) FILTER (WHERE ${AGE} >= 18 AND NOT (${NID16}))::int AS adults_without_id
        ${MEMBERS} WHERE m.mbr_status = 'active' ${b.vf('v.village_code')}`, (r) => r[0]),
    run((b) => `SELECT count(*)::int AS records, coalesce(sum(CASE WHEN u.umg_participant COLLATE "C" ~ '^[0-9]+$' THEN u.umg_participant::int END), 0)::int AS participants
        FROM ums_umuganda u JOIN ums_village v ON v.village_code = u.umg_village AND v.cell_code = ANY($1::int[]) WHERE true ${b.vf('v.village_code')}`, (r) => r[0]),
    run((b) => `SELECT count(*)::int AS total FROM ums_announcement a JOIN ums_leaders l ON l.ldr_leader_id = a.ann_leader_id
        JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[]) WHERE true ${b.vf('v.village_code')}`, (r) => r[0].total),
    run((b) => `SELECT count(*)::int AS open FROM ums_relocation_requests rl
        JOIN ums_isibo fi ON fi.isibo_code = rl.rl_from_isibo JOIN ums_village fv ON fv.village_code = fi.isibo_village_code
        JOIN ums_isibo ti ON ti.isibo_code = rl.rl_to_isibo JOIN ums_village tv ON tv.village_code = ti.isibo_village_code
       WHERE rl.rl_status IN ('REQUESTED', 'CLOSURE_APPROVED') AND ((fv.cell_code = ANY($1::int[]) ${b.vf('fv.village_code')}) OR (tv.cell_code = ANY($1::int[]) ${b.vf('tv.village_code')}))`, (r) => r[0].open),
    pendingDuplicates(cells, village),
    run((b) => `SELECT u.umg_id AS id, u.umg_title AS title, u.umg_date AS date, v.village_name, u.umg_participant AS participants
        FROM ums_umuganda u JOIN ums_village v ON v.village_code = u.umg_village AND v.cell_code = ANY($1::int[]) WHERE true ${b.vf('v.village_code')}
       ORDER BY u.umg_id DESC LIMIT 5`),
    contributions(actor, { village }),
    notifications.unreadCount(actor.userId),
    structure(actor),
  ]);

  const missing = units.villages - leaders.villages_with_leader;
  const pending = [
    { code: 'no_leader', count: missing, label: 'Umudugudu without a leader', to: '/akagali/komite' },
    { code: 'unverified_leader', count: leaders.unverified, label: 'Leaders awaiting verification by a higher level', to: '/akagali/komite' },
    { code: 'duplicate_ids', count: dup, label: 'National IDs registered more than once', to: '/akagali/residents' },
    { code: 'adults_without_id', count: residents.adults_without_id, label: 'Adults without a National ID on record', to: '/akagali/residents' },
    { code: 'relocations', count: relocations, label: 'Open relocation requests', to: '/akagali/relocations' },
  ].filter((x) => x.count > 0);
  return {
    filter: { village: village === undefined ? null : village }, villages: vil.villages, akagali: vil.akagali,
    totals: { umudugudu: units.villages, isibo: units.isibo, leaders: leaders.total, households, residents: residents.total, announcements },
    population: { male: residents.male, female: residents.female, children: residents.children, adults: residents.adults, elderly: residents.elderly },
    registration: { residents: residents.total, with_national_id: residents.with_id, adults_without_id: residents.adults_without_id, duplicate_ids: dup,
      leaders_verified: leaders.total - leaders.unverified, leaders_unverified: leaders.unverified },
    activities: { umuganda_records: umuganda.records, umuganda_participants: umuganda.participants, recent },
    contributions: { year: contrib.year, totals_households_paid: contrib.totals_households_paid, collected_rwf: contrib.collected_rwf },
    relocations: { open: relocations }, pending, notifications: { unread } };
}

/* ------------------------------------------------------------------ Umudugudu units */
const LEADER_OF_VILLAGE = `LEFT JOIN LATERAL (
    SELECT la.assignment_id, la.user_id, la.verified_at, la.start_date, a.adm_firstname, a.adm_lastname, a.adm_phone, u.usr_status
      FROM ums_admin_units au JOIN ums_leadership_assignments la ON la.unit_id = au.unit_id AND la.status = 'active' AND la.position = 'Admin'
      JOIN ums_users u ON u.usr_id = la.user_id LEFT JOIN ums_admin a ON a.adm_user_id = la.user_id
     WHERE au.level = 'village' AND au.code = v.village_code ORDER BY la.assignment_id DESC LIMIT 1) ld ON TRUE`;

function villageRow(r) {
  const leader = r.assignment_id ? {
    assignment_id: r.assignment_id, user_id: r.user_id, name: `${r.adm_firstname || ''} ${r.adm_lastname || ''}`.trim(), phone: r.adm_phone,
    account_status: r.usr_status, verified: Boolean(r.verified_at), since: r.start_date } : null;
  const flags = [];
  if (!leader) flags.push('no_leader'); else if (!leader.verified) flags.push('leader_unverified');
  if (r.duplicate_ids > 0) flags.push('duplicate_ids');
  if (r.adults_without_id > 0) flags.push('adults_without_id');
  return { village_code: r.village_code, name: r.village_name, akagali: { code: r.cell_code, name: r.c_cell_name }, isibo: r.isibo, households: r.households,
    residents: r.residents, with_national_id: r.with_id, adults_without_id: r.adults_without_id, duplicate_ids: r.duplicate_ids,
    id_coverage: r.residents ? Math.round((r.with_id / r.residents) * 100) : null, umuganda_records: r.umuganda, leader, pending: flags };
}

const VILLAGE_SELECT = `SELECT v.village_code, v.village_name, v.cell_code, c.c_cell_name, ld.*,
    (SELECT count(*)::int FROM ums_isibo i WHERE i.isibo_village_code = v.village_code) AS isibo,
    (SELECT count(*)::int FROM ums_leaders l WHERE l.ldr_village_code = v.village_code) AS households,
    (SELECT count(*)::int FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id WHERE l.ldr_village_code = v.village_code AND m.mbr_status = 'active') AS residents,
    (SELECT count(*)::int FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id WHERE l.ldr_village_code = v.village_code AND m.mbr_status = 'active' AND ${NID16}) AS with_id,
    (SELECT count(*)::int FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id WHERE l.ldr_village_code = v.village_code AND m.mbr_status = 'active'
        AND ${AGE} >= 18 AND NOT (${NID16})) AS adults_without_id,
    (SELECT count(*)::int FROM ums_identity_duplicates d WHERE d.decision IS NULL AND EXISTS (
        SELECT 1 FROM unnest(d.households) hh JOIN ums_leaders l ON l.ldr_leader_id = hh WHERE l.ldr_village_code = v.village_code)) AS duplicate_ids,
    (SELECT count(*)::int FROM ums_umuganda u WHERE u.umg_village = v.village_code) AS umuganda
  FROM ums_village v JOIN ums_cell c ON c.c_cell_code = v.cell_code ${LEADER_OF_VILLAGE}
 WHERE v.cell_code = ANY($1::int[])`;

async function villages(actor) {
  const cells = cellsOf(actor);
  return (await pool.query(`${VILLAGE_SELECT} ORDER BY v.village_name`, [cells])).rows.map(villageRow);
}

async function village(actor, code) {
  const cells = cellsOf(actor);
  const r = (await pool.query(`${VILLAGE_SELECT} AND v.village_code = $2`, [cells, code])).rows[0];
  if (!r) throw notFound('Umudugudu not found');
  const [isibo, committee, recent, contrib] = await Promise.all([
    pool.query(`SELECT i.isibo_code AS code, i.isibo_name AS name,
        (SELECT count(*)::int FROM ums_leaders l JOIN ums_users hu ON hu.usr_id = l.ldr_used_id WHERE hu.usr_isibo = i.isibo_code AND l.ldr_village_code = i.isibo_village_code) AS households,
        (SELECT count(*)::int FROM ums_members m JOIN ums_leaders l ON l.ldr_leader_id = m.mbr_leader_id JOIN ums_users hu ON hu.usr_id = l.ldr_used_id
          WHERE hu.usr_isibo = i.isibo_code AND l.ldr_village_code = i.isibo_village_code AND m.mbr_status = 'active') AS residents
        FROM ums_isibo i WHERE i.isibo_village_code = $1 ORDER BY i.isibo_name`, [code]),
    pool.query(`SELECT la.assignment_id, la.position, la.status, la.verified_at, la.start_date, a.adm_firstname, a.adm_lastname, a.adm_phone, u.usr_status
        FROM ums_admin_units au JOIN ums_leadership_assignments la ON la.unit_id = au.unit_id AND la.status = 'active'
        JOIN ums_users u ON u.usr_id = la.user_id LEFT JOIN ums_admin a ON a.adm_user_id = la.user_id
       WHERE au.level = 'village' AND au.code = $1 ORDER BY (la.position = 'Admin') DESC, la.position`, [code]),
    pool.query(`SELECT umg_id AS id, umg_title AS title, umg_date AS date, umg_participant AS participants FROM ums_umuganda WHERE umg_village = $1 ORDER BY umg_id DESC LIMIT 5`, [code]),
    contributions(actor, { village: code }),
  ]);
  return { ...villageRow(r), isibo_units: isibo.rows,
    committee: committee.rows.map((c) => ({ assignment_id: c.assignment_id, position: c.position, name: `${c.adm_firstname || ''} ${c.adm_lastname || ''}`.trim(),
      phone: c.adm_phone, account_status: c.usr_status, verified: Boolean(c.verified_at), since: c.start_date })),
    recent_activities: recent.rows, contributions: contrib };
}

/* ------------------------------------------------------------------ residents & households (READ-ONLY, masked) */
const pageOf = (page) => ({ page: page.page, limit: page.limit, offset: page.offset });
const pageResult = (data, total, p) => ({ data, pagination: { page: p.page, limit: p.limit, total, pages: Math.max(1, Math.ceil(total / p.limit)) } });

function filters(f, b, { names }) {
  const w = [];
  if (f.village !== undefined) w.push(`v.village_code = ${b.add(f.village)}`);
  if (f.isibo !== undefined) w.push(`i.isibo_code = ${b.add(f.isibo)}`);
  if (f.q) { const t = b.add(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`); w.push(`(${names.map((n) => `${n} ILIKE ${t}`).join(' OR ')})`); }
  return w.length ? ` AND ${w.join(' AND ')}` : '';
}

async function households(actor, f, page) {
  const cells = cellsOf(actor);
  const b = q(cells);
  const where = filters(f, b, { names: ['l.ldr_firstname', 'l.ldr_lastname', 'l.ldr_house'] });
  const total = (await pool.query(`SELECT count(*)::int AS n ${HOUSEHOLDS} WHERE true ${where}`, b.params)).rows[0].n;
  const lim = b.add(page.limit); const off = b.add(page.offset);
  const rows = (await pool.query(
    `SELECT l.ldr_leader_id AS id, l.ldr_house AS house, l.ldr_firstname AS firstname, l.ldr_lastname AS lastname, v.village_code, v.village_name,
        i.isibo_code, i.isibo_name, cat.cat_category_name AS category,
        (SELECT count(*)::int FROM ums_members m WHERE m.mbr_leader_id = l.ldr_leader_id AND m.mbr_status = 'active') AS members
      ${HOUSEHOLDS} LEFT JOIN ums_category cat ON cat.cat_cotegory_code = l.ldr_category_code
      WHERE true ${where} ORDER BY v.village_name, i.isibo_name NULLS LAST, l.ldr_leader_id LIMIT ${lim} OFFSET ${off}`, b.params)).rows;
  return pageResult(rows.map((r) => ({ id: r.id, house: r.house, head: `${r.firstname} ${r.lastname}`, village: { code: r.village_code, name: r.village_name },
    isibo: r.isibo_code === null ? null : { code: r.isibo_code, name: r.isibo_name }, category: r.category, members: r.members })), total, pageOf(page));
}

const memberOut = (m) => ({ resident_no: m.mbr_resident_no, name: `${m.mbr_firstname} ${m.mbr_lastname}`, relationship: m.mbr_relationship, gender: m.mbr_gender,
  age: toInt(m.age), national_id: maskNid(m.mbr_nid), status: m.mbr_status, registered_at: m.mbr_created_at });

async function household(actor, id) {
  const cells = cellsOf(actor);
  const h = (await pool.query(
    `SELECT l.ldr_leader_id AS id, l.ldr_house AS house, v.village_code, v.village_name, i.isibo_code, i.isibo_name, cat.cat_category_name AS category
       ${HOUSEHOLDS} LEFT JOIN ums_category cat ON cat.cat_cotegory_code = l.ldr_category_code WHERE l.ldr_leader_id = $2`, [cells, id])).rows[0];
  if (!h) throw notFound('Household not found');
  const members = (await pool.query(
    `SELECT m.*, ${AGE} AS age FROM ums_members m WHERE m.mbr_leader_id = $1 ORDER BY (m.mbr_relationship = 'head') DESC, m.mbr_dob`, [id])).rows;
  return { id: h.id, house: h.house, village: { code: h.village_code, name: h.village_name },
    isibo: h.isibo_code === null ? null : { code: h.isibo_code, name: h.isibo_name }, category: h.category, members: members.map(memberOut) };
}

async function residents(actor, f, page) {
  const cells = cellsOf(actor);
  const b = q(cells);
  let where = filters(f, b, { names: ['m.mbr_firstname', 'm.mbr_lastname', 'm.mbr_resident_no'] });
  if (f.gender) where += ` AND m.mbr_gender = ${b.add(f.gender)}`;
  where += f.status ? ` AND m.mbr_status = ${b.add(f.status)}` : ` AND m.mbr_status = 'active'`;
  if (f.id_status === 'missing') where += ` AND ${AGE} >= 18 AND NOT (${NID16})`;
  if (f.id_status === 'recorded') where += ` AND (${NID16})`;
  const total = (await pool.query(`SELECT count(*)::int AS n ${MEMBERS} WHERE true ${where}`, b.params)).rows[0].n;
  const lim = b.add(page.limit); const off = b.add(page.offset);
  const rows = (await pool.query(
    `SELECT m.*, ${AGE} AS age, l.ldr_leader_id AS household_id, l.ldr_house AS house, v.village_code, v.village_name, i.isibo_code, i.isibo_name
       ${MEMBERS} WHERE true ${where} ORDER BY v.village_name, i.isibo_name NULLS LAST, m.mbr_member_id LIMIT ${lim} OFFSET ${off}`, b.params)).rows;
  return pageResult(rows.map((r) => ({ ...memberOut(r), household_id: r.household_id, house: r.house, village: { code: r.village_code, name: r.village_name },
    isibo: r.isibo_code === null ? null : { code: r.isibo_code, name: r.isibo_name } })), total, pageOf(page));
}

/* ------------------------------------------------------------------ activities, infrastructure */
async function activities(actor, { village } = {}) {
  const cells = cellsOf(actor);
  if (village !== undefined) await villageOf(cells, village);
  const b = q(cells);
  const vf = village !== undefined ? `AND v.village_code = ${b.add(village)}` : '';
  const umuganda = (await pool.query(
    `SELECT u.umg_id AS id, u.umg_title AS title, u.umg_description AS description, u.umg_date AS date, v.village_code, v.village_name,
        u.umg_participant AS participants, u.umg_abagore AS women, u.umg_abagabo AS men, u.umg_urubyiruko AS youth, u.umg_agaciro AS value
       FROM ums_umuganda u JOIN ums_village v ON v.village_code = u.umg_village AND v.cell_code = ANY($1::int[]) WHERE true ${vf} ORDER BY u.umg_id DESC LIMIT 200`, b.params)).rows;
  const c = q(cells);
  const cf = village !== undefined ? `AND v.village_code = ${c.add(village)}` : '';
  const announcements = (await pool.query(
    `SELECT a.ann_id AS id, a.ann_title AS title, a.ann_body AS body, a.ann_created_date AS created, v.village_code, v.village_name
       FROM ums_announcement a JOIN ums_leaders l ON l.ldr_leader_id = a.ann_leader_id
       JOIN ums_village v ON v.village_code = l.ldr_village_code AND v.cell_code = ANY($1::int[]) WHERE true ${cf} ORDER BY a.ann_id DESC LIMIT 100`, c.params)).rows;
  return { umuganda: umuganda.map((u) => ({ ...u, participants: num(u.participants), women: num(u.women), men: num(u.men), youth: num(u.youth) })),
    totals: { umuganda_records: umuganda.length, participants: umuganda.reduce((a, u) => a + num(u.participants), 0) }, announcements };
}

async function infrastructure(actor, { village, category } = {}) {
  const cells = cellsOf(actor);
  if (village !== undefined) await villageOf(cells, village);
  const b = q(cells);
  let where = village !== undefined ? `AND v.village_code = ${b.add(village)}` : '';
  const base = `FROM ums_ibikorwa_doc d JOIN ums_village v ON v.village_code = d.ibi_village AND v.cell_code = ANY($1::int[])`;
  const categories = (await pool.query(`SELECT d.ibi_category AS category, count(*)::int AS count ${base} WHERE true ${where} GROUP BY d.ibi_category ORDER BY d.ibi_category`, b.params)).rows;
  if (category) where += ` AND d.ibi_category = ${b.add(category)}`;
  const items = (await pool.query(
    `SELECT d.ibi_id AS id, d.ibi_name AS name, d.ibi_category AS category, d.ibi_owner AS owner, d.ibi_contact AS contact, d.ibi_desc AS description, v.village_code, v.village_name
       ${base} WHERE true ${where} ORDER BY v.village_name, d.ibi_category, d.ibi_id LIMIT 500`, b.params)).rows;
  return { categories, items };
}

/** One row per village: the same figures as the Umudugudu overview, as a flat report (CSV-friendly). */
async function villageReport(actor) {
  const [vs, c] = await Promise.all([villages(actor), contributions(actor, {})]);
  return vs.map((v) => {
    const cv = c.by_village.find((x) => x.village_code === v.village_code) || {};
    return { umudugudu: v.name, akagali: v.akagali.name, leader: v.leader ? v.leader.name : '', leader_verified: v.leader ? (v.leader.verified ? 'yes' : 'no') : '',
      isibo: v.isibo, households: v.households, residents: v.residents, residents_with_national_id: v.with_national_id, adults_without_national_id: v.adults_without_id,
      duplicate_national_ids: v.duplicate_ids, umuganda_records: v.umuganda_records, [`igiceri_households_paid_${c.year}`]: cv.igiceri ? cv.igiceri.households_paid : 0,
      [`isuku_households_paid_${c.year}`]: cv.isuku ? cv.isuku.households_paid : 0, [`umutekano_households_paid_${c.year}`]: cv.umutekano ? cv.umutekano.households_paid : 0 };
  });
}

module.exports = { cellsOf, structure, dashboard, villages, village, households, household, residents, activities, infrastructure, contributions, villageReport, villageOf };
