'use strict';
// New/changed passwords are stored as bcrypt hashes (never plain text).
const bcrypt = require('bcryptjs');
module.exports = { hash: (plain) => bcrypt.hashSync(String(plain), 10) };
