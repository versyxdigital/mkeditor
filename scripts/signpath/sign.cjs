/* eslint-disable @typescript-eslint/no-require-imports -- Electron-builder loads this signing hook as CommonJS. */
const path = require('node:path');
const { signFile, signingPolicy } = require('./session.cjs');

module.exports = async function sign(configuration) {
  if (
    process.platform !== 'win32' ||
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
  )
    throw new Error(
      'SignPath packaging requires a GitHub-hosted Windows runner.',
    );
  if (configuration.hash !== 'sha256')
    throw new Error('Only SHA-256 signing is supported.');
  const root = process.env.MKEDITOR_SIGNPATH_DIR;
  if (!root || !path.isAbsolute(root))
    throw new Error('Signing session directory is missing.');
  await signFile(configuration.path, {
    root,
    buildOutput: path.join(root, 'build'),
    version: require('../../package.json').version,
    policy: signingPolicy(),
    timeout: 25 * 60_000,
  });
};
