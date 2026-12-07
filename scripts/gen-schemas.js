'use strict';
// Writes docs/schemas/<name>.schema.json from src/forms/schema.js (T-010) and src/relationships/schema.js (T-012), the single sources. Run after changing a contract.
const fs = require('fs');
const path = require('path');
const forms = require('../src/forms/schema');
const relationships = require('../src/relationships/schema');
const dir = path.join(__dirname, '..', 'docs', 'schemas');
fs.mkdirSync(dir, { recursive: true });
const all = { ...forms.jsonSchemas(), ...relationships.jsonSchemas() };
for (const k of Object.keys(all)) fs.writeFileSync(path.join(dir, `${k}.schema.json`), JSON.stringify(all[k], null, 2) + '\n');
console.log('wrote ' + Object.keys(all).length + ' schemas to docs/schemas/');
