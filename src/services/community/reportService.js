'use strict';
/**
 * Authorised reporting. Every figure is computed live from the tables and limited to the caller's jurisdiction; reports contain
 * counts and amounts only - never names, National IDs, phone numbers or vote choices.
 */
const { pool } = require('../../db');
const { P } = require('../../lib/authz/permissions');
const { rowScopeSql, scopeSql } = require('../../lib/authz');
const { pageResult } = require('../../lib/http');
const settings = require('./settingsService');

const HH = `FROM ums_households h JOIN ums_isibo i ON i.isibo_code = h.hh_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code`;
const DEFAULT_DAYS = 90;

function filters(f, params, cols) {
  const where = [];
  if (f.isibo_code !== undefined) { params.push(f.isibo_code); where.push(`${cols.isibo} = $${params.length}`); }
  if (f.akagali_code !== undefined) { params.push(f.akagali_code); where.push(`${cols.cell} = $${params.length}`); }
  return where;
}

/** Residents, households, verification, visitors, activities, relocations and infrastructure - per Isibo (group_by) or in total. */
async function community(actor, f) {
  const adultAge = await settings.get(pool, 'adult_age_years');
  const cols = { isibo: 'h.hh_isibo_code', cell: 'v.cell_code' };
  const build = (extra = []) => {
    const params = [];
    const where = [rowScopeSql(actor, P.REPORT_COMMUNITY, cols, params), ...filters(f, params, cols), ...extra];
    return { params, w: where.join(' AND ') };
  };
  const days = f.days || DEFAULT_DAYS;

  const a = build(); a.params.push(adultAge);
  const ad = `$${a.params.length}`;
  const people = (await pool.query(
    `SELECT h.hh_isibo_code AS isibo,
        count(DISTINCT h.hh_id) FILTER (WHERE h.hh_status = 'ACTIVE')::int AS households_active,
        count(DISTINCT h.hh_id) FILTER (WHERE h.hh_status = 'IN_TRANSFER')::int AS households_in_transfer,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE')::int AS residents,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_gender = 'MALE')::int AS male,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_gender = 'FEMALE')::int AS female,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) < ${ad})::int AS children,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) >= ${ad} AND r.res_national_id IS NOT NULL)::int AS adults_with_id,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) >= ${ad} AND r.res_national_id IS NULL)::int AS adults_without_id,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) < 18)::int AS age_0_17,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) BETWEEN 18 AND 35)::int AS age_18_35,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) BETWEEN 36 AND 59)::int AS age_36_59,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND date_part('year', age(current_date, r.res_dob)) >= 60)::int AS age_60_plus,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_verification = 'VERIFIED')::int AS verified,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_verification = 'PENDING')::int AS awaiting_verification,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_verification = 'REJECTED')::int AS rejected,
        count(r.res_id) FILTER (WHERE r.res_status = 'ACTIVE' AND r.res_user_id IS NOT NULL)::int AS with_account,
        count(r.res_id) FILTER (WHERE r.res_status = 'REMOVED')::int AS removed
       ${HH} LEFT JOIN ums_residents r ON r.res_household_id = h.hh_id WHERE ${a.w} GROUP BY 1`, a.params)).rows;

  const vb = build(); vb.params.push(days);
  const visitors = (await pool.query(
    `SELECT h.hh_isibo_code AS isibo, count(*) FILTER (WHERE x.vis_status = 'PRESENT')::int AS present,
            count(*) FILTER (WHERE x.vis_arrived_at >= now() - ($${vb.params.length} || ' days')::interval)::int AS arrivals
       ${HH} JOIN ums_visitors x ON x.vis_household_id = h.hh_id WHERE ${vb.w} GROUP BY 1`, vb.params)).rows;

  const ap = [];
  const actWhere = [rowScopeSql(actor, P.REPORT_COMMUNITY, { isibo: 'act.act_isibo_code', cell: 'v.cell_code' }, ap), ...filters(f, ap, { isibo: 'act.act_isibo_code', cell: 'v.cell_code' })];
  ap.push(days);
  const acts = (await pool.query(
    `SELECT act.act_isibo_code AS isibo, count(*)::int AS activities, COALESCE(sum(act.act_participants), 0)::int AS participants, COALESCE(sum(act.act_cost), 0) AS cost
       FROM ums_community_activities act JOIN ums_isibo i ON i.isibo_code = act.act_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code
      WHERE ${actWhere.join(' AND ')} AND act.act_status <> 'CANCELLED' AND act.act_date >= current_date - ($${ap.length} || ' days')::interval GROUP BY 1`, ap)).rows;

  const rp = [];
  const rel = (await pool.query(
    `SELECT s.isibo, sum(s.outgoing)::int AS outgoing_open, sum(s.incoming)::int AS incoming_open, sum(s.completed)::int AS completed_recent, sum(s.overdue)::int AS overdue FROM (
       SELECT rl.rl_from_isibo AS isibo, (rl.rl_status IN ('REQUESTED','CLOSURE_APPROVED'))::int AS outgoing, 0 AS incoming, (rl.rl_status = 'COMPLETED' AND rl.rl_completed_at >= now() - interval '30 days')::int AS completed,
              (rl.rl_status = 'CLOSURE_APPROVED' AND rl.rl_closed_at < now() - (${await settings.get(pool, 'relocation_completion_hours')} || ' hours')::interval)::int AS overdue,
              fv.cell_code AS cell FROM ums_relocation_requests rl JOIN ums_isibo fi ON fi.isibo_code = rl.rl_from_isibo JOIN ums_village fv ON fv.village_code = fi.isibo_village_code
       UNION ALL
       SELECT rl.rl_to_isibo, 0, (rl.rl_status = 'CLOSURE_APPROVED')::int, 0, 0, tv.cell_code FROM ums_relocation_requests rl JOIN ums_isibo ti ON ti.isibo_code = rl.rl_to_isibo JOIN ums_village tv ON tv.village_code = ti.isibo_village_code) s
      WHERE ${rowScopeSql(actor, P.REPORT_COMMUNITY, { isibo: 's.isibo', cell: 's.cell' }, rp)} ${f.isibo_code !== undefined ? `AND s.isibo = ${Number(f.isibo_code)}` : ''} ${f.akagali_code !== undefined ? `AND s.cell = ${Number(f.akagali_code)}` : ''} GROUP BY 1`, rp)).rows;

  const ip = [];
  const infra = (await pool.query(
    `SELECT inf.inf_isibo_code AS isibo, inf.inf_category AS category, count(*)::int AS n FROM ums_infrastructure inf JOIN ums_isibo i ON i.isibo_code = inf.inf_isibo_code
       JOIN ums_village v ON v.village_code = i.isibo_village_code WHERE inf.inf_status = 'ACTIVE' AND ${[rowScopeSql(actor, P.REPORT_COMMUNITY, { isibo: 'inf.inf_isibo_code', cell: 'v.cell_code' }, ip), ...filters(f, ip, { isibo: 'inf.inf_isibo_code', cell: 'v.cell_code' })].join(' AND ')} GROUP BY 1, 2`, ip)).rows;

  const byIsibo = new Map();
  const slot = (isibo) => { if (!byIsibo.has(isibo)) byIsibo.set(isibo, { isibo_code: isibo, households: { active: 0, in_transfer: 0 }, residents: { total: 0, male: 0, female: 0, children: 0, adults_with_national_id: 0, adults_without_national_id: 0, age_groups: { '0-17': 0, '18-35': 0, '36-59': 0, '60+': 0 }, removed: 0 }, verification: { verified: 0, awaiting: 0, rejected: 0 }, accounts: { with_account: 0 }, visitors: { present: 0, arrivals_in_period: 0 }, activities: { count: 0, participants: 0, cost: 0 }, relocations: { outgoing_open: 0, incoming_open: 0, completed_last_30_days: 0, overdue: 0 }, infrastructure: { total: 0, by_category: {} } }); return byIsibo.get(isibo); };
  for (const r of people) {
    const s = slot(r.isibo);
    s.households = { active: r.households_active, in_transfer: r.households_in_transfer };
    s.residents = { total: r.residents, male: r.male, female: r.female, children: r.children, adults_with_national_id: r.adults_with_id, adults_without_national_id: r.adults_without_id, age_groups: { '0-17': r.age_0_17, '18-35': r.age_18_35, '36-59': r.age_36_59, '60+': r.age_60_plus }, removed: r.removed };
    s.verification = { verified: r.verified, awaiting: r.awaiting_verification, rejected: r.rejected };
    s.accounts = { with_account: r.with_account };
  }
  for (const r of visitors) Object.assign(slot(r.isibo).visitors, { present: r.present, arrivals_in_period: r.arrivals });
  for (const r of acts) Object.assign(slot(r.isibo).activities, { count: r.activities, participants: r.participants, cost: Number(r.cost) });
  for (const r of rel) Object.assign(slot(r.isibo).relocations, { outgoing_open: r.outgoing_open, incoming_open: r.incoming_open, completed_last_30_days: r.completed_recent, overdue: r.overdue });
  for (const r of infra) { const s = slot(r.isibo); s.infrastructure.total += r.n; s.infrastructure.by_category[r.category] = r.n; }

  const units = [...byIsibo.values()].sort((x, y) => x.isibo_code - y.isibo_code);
  const sum = (get) => units.reduce((a, u) => a + get(u), 0);
  const total = {
    households: { active: sum((u) => u.households.active), in_transfer: sum((u) => u.households.in_transfer) },
    residents: { total: sum((u) => u.residents.total), male: sum((u) => u.residents.male), female: sum((u) => u.residents.female), children: sum((u) => u.residents.children),
      adults_with_national_id: sum((u) => u.residents.adults_with_national_id), adults_without_national_id: sum((u) => u.residents.adults_without_national_id),
      age_groups: Object.fromEntries(['0-17', '18-35', '36-59', '60+'].map((g) => [g, sum((u) => u.residents.age_groups[g])])), removed: sum((u) => u.residents.removed) },
    verification: { verified: sum((u) => u.verification.verified), awaiting: sum((u) => u.verification.awaiting), rejected: sum((u) => u.verification.rejected) },
    accounts: { with_account: sum((u) => u.accounts.with_account) },
    visitors: { present: sum((u) => u.visitors.present), arrivals_in_period: sum((u) => u.visitors.arrivals_in_period) },
    activities: { count: sum((u) => u.activities.count), participants: sum((u) => u.activities.participants), cost: sum((u) => u.activities.cost) },
    relocations: { outgoing_open: sum((u) => u.relocations.outgoing_open), incoming_open: sum((u) => u.relocations.incoming_open), completed_last_30_days: sum((u) => u.relocations.completed_last_30_days), overdue: sum((u) => u.relocations.overdue) },
    infrastructure: { total: sum((u) => u.infrastructure.total), by_category: units.reduce((m, u) => { for (const [k, n] of Object.entries(u.infrastructure.by_category)) m[k] = (m[k] || 0) + n; return m; }, {}) } };
  return { period_days: days, adult_age_years: adultAge, units: f.group_by === 'isibo' ? units : undefined, total, isibo_units_reported: units.length };
}

/** Leaders per Akagali (jurisdiction-scoped by leader.read): accounts by role and status, and Isibo units that have no active leader. */
async function leadership(actor, f) {
  const params = [];
  const scope = scopeSql(actor, P.LEADER_READ, { typeCol: 'ur.ur_scope_type', idCol: 'ur.ur_scope_id', cellExpr: 'v.cell_code' }, params);
  const rows = (await pool.query(
    `SELECT COALESCE(v.cell_code, ur.ur_scope_id) AS akagali, ur.ur_role_code AS role, p.ap_status AS status, count(*)::int AS n
       FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id LEFT JOIN ums_isibo i ON ur.ur_scope_type = 'ISIBO' AND i.isibo_code = ur.ur_scope_id
       LEFT JOIN ums_village v ON v.village_code = i.isibo_village_code
      WHERE ur.ur_role_code IN ('ISIBO_LEADER', 'AKAGALI_LEADER') AND ur.ur_ended_at IS NULL AND ${scope} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, params)).rows;
  const sp = [];
  const uncovered = (await pool.query(
    `SELECT v.cell_code AS akagali, count(*)::int AS n FROM ums_isibo i JOIN ums_village v ON v.village_code = i.isibo_village_code
      WHERE ${rowScopeSql(actor, P.LEADER_READ, { isibo: 'i.isibo_code', cell: 'v.cell_code' }, sp)} AND NOT EXISTS (
        SELECT 1 FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id WHERE ur.ur_role_code = 'ISIBO_LEADER' AND ur.ur_scope_id = i.isibo_code AND ur.ur_ended_at IS NULL AND p.ap_status = 'ACTIVE')
      GROUP BY 1`, sp)).rows;
  const out = new Map();
  const slot = (a) => { if (!out.has(a)) out.set(a, { akagali_code: a, akagali_leaders: { ACTIVE: 0, INACTIVE: 0, SUSPENDED: 0 }, isibo_leaders: { ACTIVE: 0, INACTIVE: 0, SUSPENDED: 0 }, isibo_units_without_active_leader: 0 }); return out.get(a); };
  for (const r of rows) slot(r.akagali)[r.role === 'AKAGALI_LEADER' ? 'akagali_leaders' : 'isibo_leaders'][r.status] = r.n;
  for (const r of uncovered) slot(r.akagali).isibo_units_without_active_leader = r.n;
  return [...out.values()].filter((x) => f.akagali_code === undefined || x.akagali_code === f.akagali_code).sort((a, b) => a.akagali_code - b.akagali_code);
}

/** Per-Isibo community activity summary for a date range (activity.read scope). */
async function activities(actor, f) {
  const params = [];
  const where = [rowScopeSql(actor, P.ACTIVITY_READ, { isibo: 'a.act_isibo_code', cell: 'v.cell_code' }, params), ...filters(f, params, { isibo: 'a.act_isibo_code', cell: 'v.cell_code' }), `a.act_status <> 'CANCELLED'`];
  if (f.from) { params.push(f.from); where.push(`a.act_date >= $${params.length}`); }
  if (f.to) { params.push(f.to); where.push(`a.act_date <= $${params.length}`); }
  const rows = (await pool.query(
    `SELECT a.act_isibo_code AS isibo_code, a.act_kind AS kind, count(*)::int AS activities, count(*) FILTER (WHERE a.act_status = 'COMPLETED')::int AS completed,
            COALESCE(sum(a.act_participants), 0)::int AS participants, COALESCE(sum(a.act_cost), 0) AS total_cost
       FROM ums_community_activities a JOIN ums_isibo i ON i.isibo_code = a.act_isibo_code JOIN ums_village v ON v.village_code = i.isibo_village_code
      WHERE ${where.join(' AND ')} GROUP BY 1, 2 ORDER BY 1, 2`, params)).rows;
  return rows.map((r) => ({ ...r, total_cost: Number(r.total_cost) }));
}

/** Per-election summary: status, candidates, turnout, reviews and incidents (election.report.read). Counts only. */
async function elections(f, page) {
  const params = []; const where = [];
  if (f.status) { params.push(f.status); where.push(`e.el_status = $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_elections e ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(
    `SELECT e.el_id AS id, e.el_title AS title, e.el_status AS status, e.el_scope_type AS scope_type, e.el_scope_id AS scope_id, e.el_opens_at AS opens_at, e.el_closes_at AS closes_at, (e.el_results_published_at IS NOT NULL) AS results_published,
        (SELECT count(*)::int FROM ums_election_candidates c WHERE c.ec_election_id = e.el_id) AS candidates,
        (SELECT count(*)::int FROM ums_election_candidates c WHERE c.ec_election_id = e.el_id AND c.ec_status = 'APPROVED') AS approved_candidates,
        (SELECT count(*)::int FROM ums_election_participation p WHERE p.ep_election_id = e.el_id) AS voters_participated,
        (SELECT count(*)::int FROM ums_election_ballots b WHERE b.eb_election_id = e.el_id) AS ballots_cast,
        (SELECT count(*)::int FROM ums_election_reviews r WHERE r.rv_election_id = e.el_id) AS reviews,
        (SELECT count(*)::int FROM ums_incidents n WHERE n.inc_election_id = e.el_id) AS incidents,
        (SELECT count(*)::int FROM ums_incidents n WHERE n.inc_election_id = e.el_id AND n.inc_status NOT IN ('RESOLVED','CLOSED')) AS open_incidents
       FROM ums_elections e ${w} ORDER BY e.el_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map((r) => ({ ...r, consistent: r.voters_participated === r.ballots_cast })), total, page);
}

/** Incidents by status and category, escalations and resolution time (incident.read_all). */
async function incidents(f) {
  const params = []; const where = [];
  if (f.from) { params.push(f.from); where.push(`inc_created_at >= $${params.length}`); }
  if (f.to) { params.push(f.to); where.push(`inc_created_at <= $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [byStatus, byCategory, times] = await Promise.all([
    pool.query(`SELECT inc_status AS status, count(*)::int AS n FROM ums_incidents ${w} GROUP BY 1 ORDER BY 1`, params),
    pool.query(`SELECT inc_category AS category, count(*)::int AS n, count(*) FILTER (WHERE inc_status NOT IN ('RESOLVED','CLOSED'))::int AS open FROM ums_incidents ${w} GROUP BY 1 ORDER BY 1`, params),
    pool.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE inc_escalated_at IS NOT NULL)::int AS escalated,
                       round(avg(extract(epoch FROM (inc_decided_at - inc_created_at)) / 3600) FILTER (WHERE inc_decided_at IS NOT NULL)::numeric, 1) AS avg_hours_to_decision FROM ums_incidents ${w}`, params)]);
  return { total: times.rows[0].total, escalated: times.rows[0].escalated, avg_hours_to_decision: times.rows[0].avg_hours_to_decision, by_status: byStatus.rows, by_category: byCategory.rows };
}

/** Checking Team: staff, responsibilities, verification reports and incident handling (staff.activity.read). */
async function checkingTeam(f) {
  const range = [];
  const rp = [];
  if (f.from) { rp.push(f.from); range.push(`created >= $${rp.length}`); }
  if (f.to) { rp.push(f.to); range.push(`created <= $${rp.length}`); }
  const rw = range.length ? `WHERE ${range.join(' AND ')}` : '';
  const [staff, resp, ver, inc, rev] = await Promise.all([
    pool.query(`SELECT p.ap_status AS status, count(*)::int AS n FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id WHERE ur.ur_role_code = 'CHECKING_STAFF' AND ur.ur_ended_at IS NULL GROUP BY 1`),
    pool.query(`SELECT up_perm_code AS responsibility, count(*)::int AS staff FROM ums_user_permissions WHERE up_revoked_at IS NULL GROUP BY up_perm_code ORDER BY up_perm_code COLLATE "C"`),
    pool.query(`SELECT cv_outcome AS outcome, count(*)::int AS n FROM (SELECT cv_outcome, cv_created_at AS created FROM ums_candidate_verifications) x ${rw} GROUP BY 1 ORDER BY 1`, rp),
    pool.query(`SELECT inc_status AS status, count(*)::int AS n FROM (SELECT inc_status, inc_created_at AS created FROM ums_incidents) x ${rw} GROUP BY 1 ORDER BY 1`, rp),
    pool.query(`SELECT rv_recommendation AS recommendation, count(*)::int AS n FROM (SELECT rv_recommendation, rv_submitted_at AS created FROM ums_election_reviews) x ${rw} GROUP BY 1 ORDER BY 1`, rp)]);
  return { staff: staff.rows, responsibilities: resp.rows, candidate_verifications: ver.rows, incidents: inc.rows, election_reviews: rev.rows };
}

module.exports = { community, leadership, activities, elections, incidents, checkingTeam };
