'use strict';
/**
 * Announcements and community posts.
 *   ANNOUNCEMENT  official, published by Admin / Akagali Leader / Isibo Leader for a PLATFORM, AKAGALI or ISIBO audience
 *   NOTICE, LOOKING_FOR, FOUND_ITEM   community posts by residents, always for their own Isibo
 * Residents read what is addressed to their Isibo, their Akagali, or the whole platform. Replies to a post are visible only
 * to the post's author, the replier and the leaders responsible for the post's scope (they may contain contact details).
 */
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { P, SCOPE } = require('../../lib/authz/permissions');
const { isiboJurisdiction, akagaliJurisdiction, scopeSql } = require('../../lib/authz');
const { conflict, forbidden, invalid, notFound, pageResult } = require('../../lib/http');

const COMMUNITY_KINDS = ['NOTICE', 'LOOKING_FOR', 'FOUND_ITEM'];
const shape = (p) => ({
  id: p.post_id, kind: p.post_kind, title: p.post_title, body: p.post_body, scope: { type: p.post_scope_type, id: p.post_scope_id },
  author: { user_id: p.post_author_id, name: p.author_name }, status: p.post_status, status_reason: p.post_status_reason, created_at: p.post_created_at, replies: p.replies ?? undefined });
const SEL = `SELECT p.*, trim(a.ap_first_name || ' ' || a.ap_last_name) AS author_name,
    (SELECT count(*)::int FROM ums_post_replies r WHERE r.rep_post_id = p.post_id) AS replies
  FROM ums_posts p JOIN ums_account_profiles a ON a.ap_user_id = p.post_author_id
  LEFT JOIN ums_isibo pi ON p.post_scope_type = 'ISIBO' AND pi.isibo_code = p.post_scope_id LEFT JOIN ums_village pv ON pv.village_code = pi.isibo_village_code`;

async function scopeJur(db, p) {
  if (p.post_scope_type === SCOPE.PLATFORM) return { scopeType: SCOPE.PLATFORM };
  return p.post_scope_type === SCOPE.ISIBO ? isiboJurisdiction(p.post_scope_id, db) : akagaliJurisdiction(p.post_scope_id, db);
}
/** Leaders / Admin responsible for the post's scope. */
const manages = (actor, perm, j) => Boolean(j) && actor.covers(perm, j);
/** Everyone who may read the post: managers, and residents of the addressed unit (or anyone signed in for PLATFORM posts). */
function canRead(actor, p, j) {
  if (p.post_author_id === actor.userId) return true;
  if (p.post_status !== 'PUBLISHED') return manages(actor, P.POST_READ, j);
  if (manages(actor, P.POST_READ, j)) return true;
  if (!actor.has(P.COMMUNITY_READ)) return false;
  if (p.post_scope_type === SCOPE.PLATFORM) return true;
  if (p.post_scope_type === SCOPE.ISIBO) return actor.home && actor.home.isibo === p.post_scope_id;
  return actor.home && actor.home.akagali === p.post_scope_id;
}

async function create(tx, ctx, input) {
  const { actor } = ctx;
  let type; let id;
  if (input.kind === 'ANNOUNCEMENT') {
    if (!actor.has(P.ANNOUNCEMENT_MANAGE)) throw forbidden('Only leaders and Admin publish official announcements');
    type = input.scope_type; id = input.scope_id;
    if (!type) {
      const own = [...new Set(actor.grantsFor(P.ANNOUNCEMENT_MANAGE).filter((g) => g.scopeType !== SCOPE.PLATFORM))];
      if (own.length === 1) { type = own[0].scopeType; id = own[0].scopeId; } else throw invalid({ scope_type: 'is required' });
    }
    const j = type === SCOPE.PLATFORM ? { scopeType: SCOPE.PLATFORM } : type === SCOPE.ISIBO ? await isiboJurisdiction(id, tx) : await akagaliJurisdiction(id, tx);
    if (!j) throw notFound('Unit not found');
    if (!actor.covers(P.ANNOUNCEMENT_MANAGE, j)) throw forbidden('You cannot publish announcements for this audience');
  } else {
    if (!COMMUNITY_KINDS.includes(input.kind)) throw invalid({ kind: 'is not a valid post type' });
    if (!actor.has(P.POST_CREATE) || !actor.home) throw forbidden('Only residents can create community posts');
    type = SCOPE.ISIBO; id = actor.home.isibo;                  // always the author's own Isibo
  }
  const pid = (await tx.query('INSERT INTO ums_posts (post_kind, post_title, post_body, post_scope_type, post_scope_id, post_author_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING post_id',
    [input.kind, input.title, input.body, type, type === SCOPE.PLATFORM ? null : id, actor.userId])).rows[0].post_id;
  await audit.record(tx, { actor, ip: ctx.ip, action: input.kind === 'ANNOUNCEMENT' ? 'ANNOUNCEMENT_PUBLISHED' : 'POST_CREATED', entityType: 'POST', entityId: pid, newValues: { kind: input.kind, scope_type: type, scope_id: id ?? null, title: input.title } });
  return get(actor, pid, tx);
}

async function list(actor, f, page) {
  const params = [];
  const parts = [];
  const leader = scopeSql(actor, P.POST_READ, { typeCol: 'p.post_scope_type', idCol: 'p.post_scope_id', cellExpr: 'pv.cell_code' }, params);
  parts.push(leader);
  if (actor.has(P.POST_READ)) { parts.push(`p.post_scope_type = 'PLATFORM'`); }           // leaders and Admin read platform-wide announcements
  if (actor.home && actor.has(P.COMMUNITY_READ)) {
    params.push(actor.home.isibo, actor.home.akagali);
    parts.push(`(p.post_scope_type = 'PLATFORM' OR (p.post_scope_type = 'ISIBO' AND p.post_scope_id = $${params.length - 1}) OR (p.post_scope_type = 'AKAGALI' AND p.post_scope_id = $${params.length}))`);
  }
  params.push(actor.userId);
  const mine = `p.post_author_id = $${params.length}`;
  const where = [`(((${parts.join(' OR ')}) AND p.post_status = 'PUBLISHED') OR ${mine} OR (${leader} AND p.post_status <> 'PUBLISHED'))`];
  const add = (sql, val) => { params.push(val); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.kind) add('p.post_kind = ?', f.kind);
  if (f.status) add('p.post_status = ?', f.status);
  if (f.mine) where.push(mine);
  const w = where.join(' AND ');
  const total = (await pool.query(`SELECT count(*)::int n FROM ums_posts p LEFT JOIN ums_isibo pi ON p.post_scope_type = 'ISIBO' AND pi.isibo_code = p.post_scope_id LEFT JOIN ums_village pv ON pv.village_code = pi.isibo_village_code WHERE ${w}`, params)).rows[0].n;
  params.push(page.limit, page.offset);
  const rows = (await pool.query(`${SEL} WHERE ${w} ORDER BY p.post_id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
  return pageResult(rows.map(shape), total, page);
}

async function load(db, actor, id, lock) {
  const p = (await db.query(`${SEL} WHERE p.post_id = $1 ${lock ? 'FOR UPDATE OF p' : ''}`, [id])).rows[0];
  if (!p) throw notFound('Post not found');
  const j = await scopeJur(db, p);
  if (!canRead(actor, p, j)) throw notFound('Post not found');
  return { p, j };
}
async function get(actor, id, db = pool) { return shape((await load(db, actor, id)).p); }

async function reply(tx, ctx, id, body) {
  const { p, j } = await load(tx, ctx.actor, id, true);
  if (p.post_kind === 'ANNOUNCEMENT') throw conflict('Official announcements do not take replies');
  if (p.post_status !== 'PUBLISHED') throw conflict('This post is closed');
  const rid = (await tx.query('INSERT INTO ums_post_replies (rep_post_id, rep_author_id, rep_body) VALUES ($1,$2,$3) RETURNING rep_id', [id, ctx.actor.userId, body])).rows[0].rep_id;
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'POST_REPLIED', entityType: 'POST', entityId: id, newValues: { reply_id: rid } });
  return { id: rid, post_id: id, ...(j ? {} : {}) };
}

async function replies(actor, id) {
  const { p, j } = await load(pool, actor, id);
  const seeAll = p.post_author_id === actor.userId || manages(actor, P.POST_READ, j);
  const rows = (await pool.query(
    `SELECT r.*, trim(a.ap_first_name || ' ' || a.ap_last_name) AS author_name FROM ums_post_replies r JOIN ums_account_profiles a ON a.ap_user_id = r.rep_author_id
      WHERE r.rep_post_id = $1 ${seeAll ? '' : 'AND r.rep_author_id = $2'} ORDER BY r.rep_id`, seeAll ? [id] : [id, actor.userId])).rows;
  return rows.map((r) => ({ id: r.rep_id, body: r.rep_body, author: { user_id: r.rep_author_id, name: r.author_name }, created_at: r.rep_created_at }));
}

/** The author closes a post (e.g. the item was found); a responsible leader may close it too. */
async function close(tx, ctx, id) {
  const { p, j } = await load(tx, ctx.actor, id, true);
  if (p.post_author_id !== ctx.actor.userId && !manages(ctx.actor, P.ANNOUNCEMENT_MANAGE, j)) throw forbidden();
  if (p.post_status !== 'PUBLISHED') throw conflict(`This post is already ${p.post_status.toLowerCase()}`);
  await tx.query(`UPDATE ums_posts SET post_status = 'CLOSED', post_updated_at = now() WHERE post_id = $1`, [id]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'POST_CLOSED', entityType: 'POST', entityId: id, oldValues: { status: 'PUBLISHED' }, newValues: { status: 'CLOSED' } });
  return get(ctx.actor, id, tx);
}

/** Moderation: a responsible leader hides a post with a recorded reason (the record is kept). */
async function hide(tx, ctx, id, reason) {
  const { p, j } = await load(tx, ctx.actor, id, true);
  if (!manages(ctx.actor, P.ANNOUNCEMENT_MANAGE, j)) throw forbidden();
  if (p.post_status === 'HIDDEN') throw conflict('This post is already hidden');
  await tx.query(`UPDATE ums_posts SET post_status = 'HIDDEN', post_status_reason = $2, post_updated_at = now() WHERE post_id = $1`, [id, reason]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'POST_HIDDEN', entityType: 'POST', entityId: id, reason, oldValues: { status: p.post_status }, newValues: { status: 'HIDDEN' } });
  return get(ctx.actor, id, tx);
}

module.exports = { create, list, get, reply, replies, close, hide };
