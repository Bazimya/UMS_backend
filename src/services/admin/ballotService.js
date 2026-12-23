'use strict';
/**
 * Ballot secrecy: key ceremony, encrypted ballot box, tally.
 *
 *  1. KEY CEREMONY (Senior Admin, before voting): the server generates an RSA key pair for the election, stores ONLY the public key and
 *     hands the private key to the Senior Admin once. It is never stored, logged or audited.
 *  2. CASTING (voting service): the voter's choice is encrypted with the public key (randomised RSA-OAEP) and queued. The plaintext choice
 *     never appears in any SQL statement, log, dump or table; the queue row carries no voter, no time and no sequence.
 *  3. TALLY (Senior Admin, after voting closed): the key holder supplies the private key; ONE transaction decrypts every queued ballot,
 *     checks it, shuffles with a CSPRNG, inserts the ballots, empties the queue and stamps el_tallied_at. All final ballots share that
 *     transaction id, which belongs to no voter, and their physical order is random.
 *
 * What this protects against: anyone with database access (read-only user, SQL injection, backups, statement logs, a DBA).
 * What it does NOT protect against: a compromised application server while a vote is being cast (it sees the plaintext in memory), or the
 * key holder combined with a copy of the database taken before the tally (queue rows are linked to participation rows until then).
 */
const crypto = require('crypto');
const { pool } = require('../../db');
const audit = require('../../lib/audit');
const { AppError, conflict, invalid, notFound } = require('../../lib/http');
const elections = require('./electionService');

const KEY_BITS = Math.max(2048, Number(process.env.BALLOT_KEY_BITS) || 3072);
const OAEP = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
const fingerprintOf = (publicPem) => crypto.createHash('sha256').update(publicPem).digest('hex');

/** Senior Admin, before voting opens. Returns the private key ONCE. */
async function createKeys(tx, ctx, electionId) {
  const el = await elections.load(tx, electionId, { lock: true });
  if (el.el_ballot_public_key) throw conflict('Ballot keys already exist for this election and cannot be replaced');
  if (!['DRAFT', 'SCHEDULED'].includes(el.el_status)) throw conflict(`Ballot keys must be created before voting opens (the election is ${el.el_status})`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: KEY_BITS,
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const fp = fingerprintOf(publicKey);
  await tx.query('UPDATE ums_elections SET el_ballot_public_key = $2, el_ballot_key_fingerprint = $3, el_updated_at = now() WHERE el_id = $1', [electionId, publicKey, fp]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_BALLOT_KEY_CREATED', entityType: 'ELECTION', entityId: electionId, newValues: { fingerprint: fp, bits: KEY_BITS } });
  return { private_key_pem: privateKey, public_key_fingerprint: fp, bits: KEY_BITS };
}

/** Voting service: encrypt a choice for the box. Randomised (OAEP + nonce), so equal choices give different ciphertexts. */
function seal(publicPem, candidateId) {
  const payload = Buffer.from(JSON.stringify({ c: candidateId, n: crypto.randomBytes(16).toString('hex') }));
  return crypto.publicEncrypt({ key: publicPem, ...OAEP }, payload);
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i -= 1) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Senior Admin, after voting closed. All-or-nothing: any problem aborts and leaves the queue untouched. */
async function tally(tx, ctx, electionId, privateKeyPem) {
  const el = await elections.load(tx, electionId, { lock: true });
  if (el.el_status !== 'CLOSED') throw conflict(`Only a closed election can be tallied (it is ${el.el_status})`);
  if (el.el_tallied_at) throw conflict('This election has already been tallied');
  if (!el.el_ballot_public_key) throw conflict('This election has no ballot keys');
  let priv;
  try {
    priv = crypto.createPrivateKey(privateKeyPem);
    if (fingerprintOf(crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' })) !== el.el_ballot_key_fingerprint) throw new Error('mismatch');
  } catch (_) { throw invalid({ private_key: 'is not the private key of this election' }); }
  const queued = (await tx.query('SELECT bq_ciphertext FROM ums_ballot_queue WHERE bq_election_id = $1', [electionId])).rows;
  const valid = new Set((await tx.query(`SELECT ec_id FROM ums_election_candidates WHERE ec_election_id = $1 AND ec_status = 'APPROVED' AND ec_published_at IS NOT NULL`, [electionId])).rows.map((r) => r.ec_id));
  const choices = [];
  for (const row of queued) {
    let c;
    try { c = JSON.parse(crypto.privateDecrypt({ key: priv, ...OAEP }, row.bq_ciphertext).toString()).c; } catch (_) { throw new AppError(409, 'TALLY_ABORTED', 'A queued ballot could not be decrypted; nothing was changed'); }
    if (!valid.has(c)) throw new AppError(409, 'TALLY_ABORTED', 'A queued ballot names a candidate who is not on the published list; nothing was changed');
    choices.push(c);
  }
  const c = await elections.counts(tx, electionId);
  if (c.participants !== c.ballots + queued.length) throw new AppError(409, 'TALLY_ABORTED', 'The number of ballots does not match the number of voters who participated; nothing was changed', { participants: c.participants, ballots: c.ballots + queued.length });
  shuffle(choices);
  if (choices.length) await tx.query('INSERT INTO ums_election_ballots (eb_election_id, eb_candidate_id) SELECT $1, x FROM unnest($2::int[]) AS x', [electionId, choices]);
  await tx.query('DELETE FROM ums_ballot_queue WHERE bq_election_id = $1', [electionId]);
  await tx.query('UPDATE ums_elections SET el_tallied_at = now(), el_updated_at = now() WHERE el_id = $1', [electionId]);
  await audit.record(tx, { actor: ctx.actor, ip: ctx.ip, action: 'ELECTION_TALLIED', entityType: 'ELECTION', entityId: electionId, newValues: { ballots_tallied: choices.length } });
  return status(tx, electionId);
}

/** SHA-256 over the final ballots (id:candidate, sorted by id): lets auditors confirm the tallied set was not altered later. */
async function fingerprint(db, electionId) {
  const rows = (await db.query('SELECT eb_id::text AS id, eb_candidate_id AS c FROM ums_election_ballots WHERE eb_election_id = $1 ORDER BY eb_id', [electionId])).rows;
  return crypto.createHash('sha256').update(rows.map((r) => `${r.id}:${r.c}`).join('\n')).digest('hex');
}

async function status(db, electionId) {
  const el = (await db.query('SELECT el_id, el_status, el_ballot_key_fingerprint, el_tallied_at FROM ums_elections WHERE el_id = $1', [electionId])).rows[0];
  if (!el) throw notFound('Election not found');
  const c = await elections.counts(db, electionId);
  return { election_id: electionId, key_ready: Boolean(el.el_ballot_key_fingerprint), key_fingerprint: el.el_ballot_key_fingerprint, queued_encrypted_ballots: c.queued,
    ballots_tallied: c.ballots, voters_participated: c.participants, tallied_at: el.el_tallied_at, ballots_sha256: await fingerprint(db, electionId) };
}

module.exports = { createKeys, seal, tally, status, fingerprint, shuffle };
