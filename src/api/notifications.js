'use strict';
/**
 * /api/v1/notifications - the signed-in user's own notifications (legacy session: Umudugudu Leader, Isibo Leader ...).
 * Only rows addressed to the caller are ever read or marked; the Akagali Leader portal has the same endpoints under /api/akagali.
 */
const express = require('express');
const notifications = require('../services/notificationService');
const { h, validate, notFound } = require('./http');

const router = express.Router();

router.get('/notifications', h(async (req) => {
  const q = validate(req.query, { unread: { type: 'bool' }, limit: { type: 'int', min: 1, max: 100, default: 30 }, offset: { type: 'int', min: 0, default: 0 } });
  return notifications.list(req.user.userId, q);
}));
router.get('/notifications/unread-count', h(async (req) => ({ unread: await notifications.unreadCount(req.user.userId) })));
router.post('/notifications/read-all', h(async (req) => ({ marked: await notifications.markAllRead(req.user.userId) })));
router.post('/notifications/:id/read', h(async (req) => {
  if (!/^\d{1,9}$/.test(req.params.id) || !(await notifications.markRead(req.user.userId, Number(req.params.id)))) throw notFound('Notification');
  return { read: true };
}));

module.exports = router;
