'use strict';
// The search field's edge and focus ring read at 3:1, light themes too (12-09, UI note #438: under Cloud the edge was 1.31:1
// and the focus ring 1.60:1 against the page).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'page.js'), 'utf8');
assert.match(src, /input\[type=search\] \{[^}]*border: 1px solid color-mix\(in srgb, var\(--muted\) 70%, var\(--bg\)\);/, 'an edge you can see');
assert.match(src, /input\[type=search\]:focus-visible \{ outline: 2px solid var\(--accent\); outline-offset: 2px; \}/, 'a focus ring in the accent');
console.log('search-field-edge: the search field has an edge and a ring you can see: passed');
