'use strict';

const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

// Fail the build if a required evidence file is missing or unreadable.
require('../apps/web/lib/report').buildReport();

// Publish only the dashboard assets. Evidence is read by the API.
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
for (const name of ['index.html', 'styles.css', 'app.js']) {
  fs.copyFileSync(path.join(root, 'apps/web/public', name), path.join(dist, name));
}
fs.copyFileSync(path.join(root, 'docs/assets/logo.svg'), path.join(dist, 'assets/logo.svg'));
