'use strict';
const app = require('./app');
const port = process.env.PORT || 5000;
app.listen(port, '127.0.0.1', () => console.log(`UMS backend listening on http://127.0.0.1:${port}`));
