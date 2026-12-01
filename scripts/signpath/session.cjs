/* eslint-disable @typescript-eslint/no-require-imports -- Shared by CommonJS electron-builder hooks and their fixtures. */
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createReadStream } = require('node:fs');

const stages = ['application', 'uninstaller', 'installer'];

function signingPolicy(env = process.env) {
  const policy = env.MKEDITOR_SIGNPATH_POLICY;
  if (!['test-signing', 'release-signing'].includes(policy))
    throw new Error(
      'An explicit test-signing or release-signing policy is required.',
    );
  if (env.GITHUB_REPOSITORY !== 'versyxdigital/mkeditor')
    throw new Error('Signing is restricted to the MKEditor repository.');
  const ref = env.GITHUB_REF;
  if (policy === 'release-signing' && ref !== 'refs/heads/main')
    throw new Error('Release signing is restricted to main.');
  if (
    !['refs/heads/main', 'refs/heads/develop'].includes(ref) &&
    !/^refs\/heads\/v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(ref ?? '')
  )
    throw new Error(
      'Test signing requires develop, main, or a version branch.',
    );
  return policy;
}

function stageFiles(version) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
    throw new Error('Invalid signing version.');
  return {
    application: 'MKEditor.exe',
    uninstaller: `mkeditor-setup-${version}.__uninstaller.exe`,
    installer: `mkeditor-setup-${version}.exe`,
  };
}

async function digest(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = crypto.createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

async function readJSON(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJSON(file, value) {
  const temporary = `${file}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
  });
  await fs.rename(temporary, file);
}

async function waitFor(check, timeout = 20 * 60_000, interval = 250) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the signing stage.');
}

/** Keep electron-builder paused until a verified signed artifact replaces this exact input. */
async function signFile(
  file,
  { root, buildOutput, version, policy, timeout, interval },
) {
  const names = stageFiles(version);
  const stage = stages.find((item) => path.basename(file) === names[item]);
  if (!stage) throw new Error('Unexpected executable requested for signing.');
  const expected = path.resolve(
    buildOutput,
    stage === 'application' ? 'win-unpacked' : '',
    names[stage],
  );
  if (path.resolve(file) !== expected)
    throw new Error('Unexpected signing destination.');
  const stageRoot = path.join(root, stage);
  await fs.mkdir(stageRoot);
  await fs.mkdir(path.join(stageRoot, 'unsigned'));
  const input = path.join(stageRoot, 'unsigned', names[stage]);
  const before = await digest(file);
  await fs.copyFile(file, input);
  if ((await digest(input)) !== before)
    throw new Error('Signing input changed while staging.');
  await writeJSON(path.join(stageRoot, 'request.json'), {
    stage,
    fileName: names[stage],
    sha256: before,
  });
  const verified = await waitFor(
    async () => {
      if (await readJSON(path.join(root, 'abort.json')))
        throw new Error('Signing was cancelled.');
      return readJSON(path.join(stageRoot, 'verified.json'));
    },
    timeout,
    interval,
  );
  const signed = path.join(stageRoot, 'signed', names[stage]);
  if (
    verified.stage !== stage ||
    verified.fileName !== names[stage] ||
    verified.policy !== policy ||
    !['test-signing', 'release-signing'].includes(policy) ||
    typeof verified.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(verified.sha256) ||
    (await digest(signed)) !== verified.sha256
  )
    throw new Error('Signed artifact does not match its verification report.');
  if ((await digest(file)) !== before)
    throw new Error('Signing destination changed while waiting.');
  await fs.copyFile(signed, file);
  await writeJSON(path.join(stageRoot, 'completed.json'), {
    stage,
    sha256: verified.sha256,
  });
}

module.exports = {
  stages,
  signingPolicy,
  stageFiles,
  digest,
  readJSON,
  writeJSON,
  waitFor,
  signFile,
};
