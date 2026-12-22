'use strict';
// Shared jurisdiction helpers for the community modules.
const { P, SCOPE } = require('../../lib/authz/permissions');
const { isiboJurisdiction } = require('../../lib/authz');
const { forbidden, invalid, notFound } = require('../../lib/http');

/**
 * The Isibo an action applies to. An Isibo Leader may omit isibo_code (their single Isibo is used); an Akagali Leader must name
 * an Isibo of their own Akagali. The code is never trusted: it is looked up and checked against the actor's grants.
 */
async function resolveIsibo(db, actor, perm, isiboCode) {
  let code = isiboCode;
  if (code === undefined) {
    const own = [...new Set(actor.grantsFor(perm).filter((g) => g.scopeType === SCOPE.ISIBO).map((g) => g.scopeId))];
    if (own.length !== 1) throw invalid({ isibo_code: 'is required' });
    [code] = own;
  }
  const j = await isiboJurisdiction(code, db);
  if (!j) throw notFound('Isibo not found');
  if (!actor.covers(perm, j)) throw forbidden('This Isibo is outside your jurisdiction');
  return j;
}

/** May the actor read a record of this Isibo? Leaders by grant; residents (community.read) by their own Isibo or, with level 'akagali', Akagali. */
function canView(actor, perm, j, level = 'isibo') {
  if (actor.covers(perm, j)) return true;
  if (actor.home && actor.has(P.COMMUNITY_READ)) return level === 'akagali' ? actor.home.akagali === j.akagaliId : actor.home.isibo === j.scopeId;
  return false;
}

module.exports = { resolveIsibo, canView };
