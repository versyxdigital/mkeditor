/* eslint-disable @typescript-eslint/no-require-imports -- Electron-builder loads these build hooks as CommonJS. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { readJSON } = require('./session.cjs');
const base = require('../../package.json').build;
const root = process.env.MKEDITOR_SIGNPATH_DIR;
if (!root || !path.isAbsolute(root))
  throw new Error('Signing session directory is missing.');

module.exports = {
  ...base,
  directories: { ...base.directories, output: path.join(root, 'build') },
  forceCodeSigning: true,
  win: {
    ...base.win,
    signtoolOptions: {
      sign: require.resolve('./sign.cjs'),
      signingHashAlgorithms: ['sha256'],
    },
    // These are redistributed upstream executables, not MKEditor binaries.
    signExts: ['!elevate.exe', '!chrome_crashpad_handler.exe'],
  },
  afterSign: async ({ appOutDir }) => {
    const verified = await readJSON(
      path.join(root, 'application', 'verified.json'),
    );
    if (!verified?.subject)
      throw new Error('Application publisher verification is missing.');
    const config = path.join(appOutDir, 'resources', 'app-update.yml');
    const yaml = await fs.readFile(config, 'utf8');
    if (/^publisherName:/m.test(yaml))
      throw new Error('Unexpected preconfigured update publisher.');
    await fs.writeFile(
      config,
      `${yaml.trimEnd()}\npublisherName:\n  - ${JSON.stringify(verified.subject)}\n`,
    );
  },
};
