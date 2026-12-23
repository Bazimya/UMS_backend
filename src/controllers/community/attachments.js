'use strict';
const express = require('express');
const multer = require('multer');
const { asyncHandler, validate, v, badRequest } = require('../../lib/http');
const { withTransaction } = require('../../lib/tx');
const svc = require('../../services/community/attachmentService');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: svc.MAX_BYTES, files: 1, fields: 5 } });
const ownerRules = { owner_type: v.str({ max: 30, pattern: /^[A-Z_]+$/ }), owner_id: v.int({ min: 1 }) };

router.post('/', upload.single('file'), asyncHandler(async (req, res) => {
  const o = validate(req.body, ownerRules);
  const a = await withTransaction((tx) => svc.save(tx, { actor: req.actor, ip: req.ip }, o.owner_type, o.owner_id, req.file));
  res.status(201).json({ data: a });
}));
router.get('/', asyncHandler(async (req, res) => {
  const o = validate(req.query, ownerRules);
  res.json({ data: await svc.list(req.actor, o.owner_type, o.owner_id) });
}));
router.get('/:id', asyncHandler(async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) throw badRequest('Invalid id');
  const f = await svc.open(req.actor, Number(req.params.id));
  res.set({ 'Content-Type': f.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename="${encodeURIComponent(f.name)}"` });
  res.sendFile(f.file);
}));
module.exports = router;
