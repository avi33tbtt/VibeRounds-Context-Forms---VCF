'use strict';
// Writes docs/schemas/<name>.schema.json from src/forms/schema.js (the single source). Run after changing a contract.
const fs = require('fs');
const path = require('path');
const { jsonSchemas } = require('../src/forms/schema');
const dir = path.join(__dirname, '..', 'docs', 'schemas');
fs.mkdirSync(dir, { recursive: true });
const all = jsonSchemas();
for (const k of Object.keys(all)) fs.writeFileSync(path.join(dir, `${k}.schema.json`), JSON.stringify(all[k], null, 2) + '\n');
console.log('wrote ' + Object.keys(all).length + ' schemas to docs/schemas/');
