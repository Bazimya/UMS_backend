'use strict';
// Admin dashboard: counts computed from the live tables only (nothing is estimated or hard-coded).
const { pool } = require('../../db');

async function summary() {
  const [leaders, staff, approvals, incidents, geo, elections, active, people] = await Promise.all([
    pool.query(
      `SELECT ur.ur_role_code AS role, p.ap_status AS status, count(*)::int AS n
         FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
        WHERE ur.ur_role_code IN ('ISIBO_LEADER','AKAGALI_LEADER') AND ur.ur_ended_at IS NULL GROUP BY 1, 2`),
    pool.query(
      `SELECT p.ap_status AS status, count(*)::int AS n
         FROM ums_user_roles ur JOIN ums_account_profiles p ON p.ap_user_id = ur.ur_user_id
        WHERE ur.ur_role_code = 'CHECKING_STAFF' AND ur.ur_ended_at IS NULL GROUP BY 1`),
    pool.query(`SELECT count(*)::int AS n FROM ums_approval_requests WHERE apr_status = 'PENDING'`),
    pool.query(`SELECT inc_status AS status, count(*)::int AS n FROM ums_incidents GROUP BY 1`),
    pool.query(`SELECT (SELECT count(*)::int FROM ums_isibo) AS isibo_units, (SELECT count(*)::int FROM ums_cell) AS akagali_units`),
    pool.query(`SELECT el_status AS status, count(*)::int AS n FROM ums_elections GROUP BY 1`),
    pool.query(
      `SELECT el_id AS id, el_title AS title, el_status AS status, el_opens_at AS opens_at, el_closes_at AS closes_at
         FROM ums_elections WHERE el_status IN ('SCHEDULED','OPEN','SUSPENDED') ORDER BY el_opens_at LIMIT 10`),
    pool.query(
      `SELECT (SELECT count(*)::int FROM ums_households WHERE hh_status = 'ACTIVE') AS households_active,
              (SELECT count(*)::int FROM ums_households WHERE hh_status = 'IN_TRANSFER') AS households_in_transfer,
              (SELECT count(*)::int FROM ums_residents WHERE res_status = 'ACTIVE') AS residents,
              (SELECT count(*)::int FROM ums_residents WHERE res_status = 'ACTIVE' AND res_verification = 'VERIFIED') AS verified`)]);

  const byRole = (role) => {
    const rows = leaders.rows.filter((r) => r.role === role);
    const of = (s) => rows.find((r) => r.status === s)?.n || 0;
    return { total: rows.reduce((a, r) => a + r.n, 0), active: of('ACTIVE'), inactive: of('INACTIVE'), suspended: of('SUSPENDED') };
  };
  const st = (s) => staff.rows.find((r) => r.status === s)?.n || 0;
  const inc = Object.fromEntries(incidents.rows.map((r) => [r.status, r.n]));
  return {
    leaders: { isibo_leaders: byRole('ISIBO_LEADER'), akagali_leaders: byRole('AKAGALI_LEADER') },
    checking_team: { total: st('ACTIVE') + st('INACTIVE') + st('SUSPENDED'), active: st('ACTIVE'), inactive: st('INACTIVE') },
    pending_approvals: approvals.rows[0].n,
    incidents: {
      open: Object.entries(inc).filter(([s]) => !['RESOLVED', 'CLOSED'].includes(s)).reduce((a, [, n]) => a + n, 0), by_status: inc },
    units: geo.rows[0],
    households: { active: people.rows[0].households_active, in_transfer: people.rows[0].households_in_transfer },
    residents: { registered: people.rows[0].residents, verified: people.rows[0].verified },
    elections: { by_status: Object.fromEntries(elections.rows.map((r) => [r.status, r.n])), current: active.rows } };
}

module.exports = { summary };
