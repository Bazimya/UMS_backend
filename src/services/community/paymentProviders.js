'use strict';
/**
 * Payment provider registry. No provider is selected yet (the specification leaves it open), so none is registered and
 * payments are completed by an Admin confirmation. When a provider is chosen, register an adapter at start-up:
 *
 *   register('name', {
 *     // verify the callback's authenticity (signature) and describe the settlement, or throw
 *     async parseCallback(body, headers) -> { reference, provider_reference, status: 'SUCCESSFUL'|'FAILED', note? }
 *   })
 *
 * POST /api/payments/callback/:provider then settles the matching payment exactly once (unique provider references).
 */
const adapters = new Map();
const register = (name, adapter) => adapters.set(String(name).toUpperCase(), adapter);
const get = (name) => adapters.get(String(name).toUpperCase());
const names = () => [...adapters.keys()];
module.exports = { register, get, names };
