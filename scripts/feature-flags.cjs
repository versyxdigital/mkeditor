const fs = require('node:fs');
const path = require('node:path');
const defaults = require('../src/app/config/features.json');

function featureFlags(env = process.env) {
  const value = env.MKEDITOR_ENABLE_GOOGLE_DRIVE;
  if (value !== undefined && value !== 'true' && value !== 'false')
    throw new Error('MKEDITOR_ENABLE_GOOGLE_DRIVE must be true or false.');
  return {
    googleDrive: value === undefined ? defaults.googleDrive : value === 'true',
  };
}

function writeFeatureFlags(
  root = path.resolve(__dirname, '..'),
  env = process.env,
) {
  const target = path.join(root, 'dist/app/config/features.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(featureFlags(env), null, 2) + '\n');
}

module.exports = { featureFlags, writeFeatureFlags };
