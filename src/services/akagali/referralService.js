'use strict';
/**
 * Correction referral. The Akagali Leader has READ-ONLY access to household information: when a record looks wrong, this
 * sends a request to the Umudugudu Leader who owns the record (a notification), and writes an audit entry. Nothing is edited.
 */
const audit = require('../../lib/audit');
const { conflict } = require('../../lib/http');
const notifications = require('../notificationService');
const portal = require('./portalService');

async function referCorrection(tx, ctx, householdId, message) {
  const h = await portal.household(ctx.actor, householdId);   // 404 when the household is outside the actor's Akagali
  const leaders = await notifications.villageLeaderIds(tx, h.village.code);
  if (!leaders.length) throw conflict(`${h.village.name} has no active Umudugudu Leader to receive this request. Add a leader first.`);
  const cell = await notifications.cellOfVillage(tx, h.village.code);
  await notifications.notify(tx, leaders, { type: 'correction_request', title: `Correction requested: household ${h.house || `#${h.id}`}`,
    body: `${ctx.actor.username} (Akagali Leader) asks you to check this household: ${message}`, villageCode: h.village.code, cellCode: cell,
    data: { household_id: h.id }, createdBy: ctx.actor.userId });
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'CORRECTION_REFERRED', entityType: 'HOUSEHOLD', entityId: h.id, reason: message,
    newValues: { village_code: h.village.code, recipients: leaders.length } });
  return { household_id: h.id, sent_to: leaders.length };
}

module.exports = { referCorrection };
