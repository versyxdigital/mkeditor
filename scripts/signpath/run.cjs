/* eslint-disable @typescript-eslint/no-require-imports -- Shares CommonJS modules with the electron-builder hooks. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const {
  stages,
  stageFiles,
  digest,
  readJSON,
  writeJSON,
  waitFor,
  signingPolicy,
} = require('./session.cjs');

const repository = path.resolve(__dirname, '../..');

function sessionRoot() {
  if (
    process.platform !== 'win32' ||
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
  )
    throw new Error(
      'Signing automation requires a GitHub-hosted Windows runner.',
    );
  const root = path.join(repository, 'out', 'signpath');
  if (path.resolve(process.env.MKEDITOR_SIGNPATH_DIR ?? '') !== root)
    throw new Error('Unexpected signing session directory.');
  return root;
}

async function start(root) {
  const policy = signingPolicy();
  await fs.mkdir(path.dirname(root), { recursive: true });
  // Each hosted job gets a fresh workspace. Never reuse a previous signing session.
  await fs.mkdir(root);
  await writeJSON(path.join(root, 'session.json'), { policy });
  const log = await fs.open(path.join(root, 'packaging.log'), 'wx');
  const worker = spawn(process.execPath, [__filename, 'worker'], {
    cwd: repository,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log.fd, log.fd],
  });
  await new Promise((resolve, reject) => {
    worker.once('spawn', resolve);
    worker.once('error', reject);
  });
  await writeJSON(path.join(root, 'worker.json'), { pid: worker.pid });
  worker.unref();
  await log.close();
}

async function worker(root) {
  const builder = spawn(
    process.execPath,
    [
      path.join(repository, 'node_modules/electron-builder/cli.js'),
      '--win',
      'nsis',
      '--x64',
      '--publish',
      'never',
      '--config',
      path.join(__dirname, 'electron-builder.cjs'),
    ],
    { cwd: repository, stdio: 'inherit', windowsHide: true },
  );
  const code = await new Promise((resolve) => {
    builder.once('error', () => resolve(1));
    builder.once('exit', (value) => resolve(value ?? 1));
  });
  await writeJSON(path.join(root, 'result.json'), { code });
  process.exitCode = code;
}

async function waitStage(root, stage) {
  if (!stages.includes(stage)) throw new Error('Unknown signing stage.');
  const session = await readJSON(path.join(root, 'session.json'));
  if (session?.policy !== signingPolicy())
    throw new Error('Signing session policy changed.');
  const request = await waitFor(async () => {
    const result = await readJSON(path.join(root, 'result.json'));
    if (result)
      throw new Error(
        'Packaging exited before the requested signing stage; see packaging.log.',
      );
    return readJSON(path.join(root, stage, 'request.json'));
  });
  const names = stageFiles(require('../../package.json').version);
  if (request.stage !== stage || request.fileName !== names[stage])
    throw new Error('Unexpected signing request.');
  const input = path.join(root, stage, 'unsigned', names[stage]);
  if ((await digest(input)) !== request.sha256)
    throw new Error('Unsigned artifact changed.');
  await fs.appendFile(
    process.env.GITHUB_OUTPUT,
    [`input=${input}`, `output=${path.join(root, stage, 'signed')}`, ''].join(
      '\n',
    ),
  );
}

async function verifyFinalMetadata(root, version, policy) {
  if (!['test-signing', 'release-signing'].includes(policy))
    throw new Error('Invalid signing policy.');
  const names = stageFiles(version);
  const reports = [];
  for (const stage of stages) {
    const verified = await readJSON(path.join(root, stage, 'verified.json'));
    const completed = await readJSON(path.join(root, stage, 'completed.json'));
    if (
      !verified?.fingerprint ||
      completed?.sha256 !== verified.sha256 ||
      verified.policy !== policy
    )
      throw new Error(`Missing verified ${stage} result.`);
    if (reports.length && reports[0].fingerprint !== verified.fingerprint)
      throw new Error('Signing certificates differ across packaging stages.');
    reports.push(verified);
  }
  const build = path.join(root, 'build');
  const installer = path.join(build, names.installer);
  const app = path.join(build, 'win-unpacked', names.application);
  if (
    (await digest(installer)) !== reports[2].sha256 ||
    (await digest(app)) !== reports[0].sha256
  )
    throw new Error('Signed executable changed after verification.');
  const yaml = await fs.readFile(path.join(build, 'latest.yml'), 'utf8');
  const hashes = [
    ...yaml.matchAll(/^\s*(?:-\s*)?sha512:\s*([a-zA-Z0-9+/=]+)\s*$/gm),
  ];
  const expected = await digest(installer, 'sha512', 'base64');
  if (hashes.length < 2 || hashes.some((match) => match[1] !== expected))
    throw new Error(
      'Update metadata does not describe the final signed installer.',
    );
  if (!(await fs.stat(`${installer}.blockmap`)).size)
    throw new Error('Installer blockmap is missing.');
  const updater = await fs.readFile(
    path.join(build, 'win-unpacked/resources/app-update.yml'),
    'utf8',
  );
  if (!updater.includes(`  - ${JSON.stringify(reports[0].subject)}\n`))
    throw new Error('Update publisher does not match the signing certificate.');
  return reports;
}

async function finish(root) {
  const policy = signingPolicy();
  const session = await readJSON(path.join(root, 'session.json'));
  if (session?.policy !== policy)
    throw new Error('Signing session policy changed.');
  const result = await waitFor(
    () => readJSON(path.join(root, 'result.json')),
    5 * 60_000,
  );
  if (result.code !== 0)
    throw new Error('Packaging failed; see packaging.log.');
  const reports = await verifyFinalMetadata(
    root,
    require('../../package.json').version,
    policy,
  );
  await writeJSON(path.join(root, 'verification.json'), {
    policy,
    reports,
  });
  await fs.appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    `# MKEditor ${policy}\n\nAll three executables were signed and verified. Update hashes match the final signed installer.\n\n` +
      (policy === 'test-signing'
        ? '**Test certificate: these files are for internal testing and are not public release assets.**\n'
        : 'Release signatures verified against Windows trust.\n'),
  );
}

async function stop(root) {
  if (!(await readJSON(path.join(root, 'worker.json')))) return;
  await writeJSON(path.join(root, 'abort.json'), { cancelled: true });
  if (await readJSON(path.join(root, 'result.json'))) return;
  const { pid } = await readJSON(path.join(root, 'worker.json'));
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error('Invalid packaging worker PID.');
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    // A worker may finish between the result check and taskkill.
    if (!(await readJSON(path.join(root, 'result.json'))))
      throw new Error('Could not stop packaging worker.');
  }
}

function verifyStage(
  root,
  stage,
  { execute = execFileSync, timeout = 180_000 } = {},
) {
  if (!stages.includes(stage)) throw new Error('Unknown signing stage.');
  try {
    execute(
      'pwsh',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        path.join(__dirname, 'verify.ps1'),
        '-Stage',
        stage,
      ],
      {
        cwd: repository,
        stdio: 'inherit',
        windowsHide: true,
        timeout,
        env: { ...process.env, MKEDITOR_SIGNPATH_DIR: root },
      },
    );
  } catch (error) {
    if (error.code === 'ETIMEDOUT')
      throw new Error(
        `Signature verification timed out for ${stage}; inspect its last progress message.`,
        { cause: error },
      );
    throw error;
  }
}

module.exports = { verifyFinalMetadata, verifyStage };

if (require.main === module) {
  const commands = {
    start,
    worker,
    wait: waitStage,
    verify: verifyStage,
    finish,
    stop,
  };
  Promise.resolve()
    .then(async () => {
      const command = commands[process.argv[2]];
      if (!command) throw new Error('Unknown signing command.');
      await command(sessionRoot(), process.argv[3]);
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
