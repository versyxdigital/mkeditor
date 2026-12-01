/** @jest-environment node */
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  stages,
  stageFiles,
  signFile,
  digest,
  readJSON,
  writeJSON,
  waitFor,
  signingPolicy,
} from '../scripts/signpath/session.cjs';
import { verifyFinalMetadata, verifyStage } from '../scripts/signpath/run.cjs';

const version = '5.2.0';
const policy = 'test-signing';
let root: string;
let buildOutput: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mkeditor-signing-'));
  buildOutput = join(root, 'build');
  await mkdir(join(buildOutput, 'win-unpacked/resources'), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test('a blocked verification process times out without publishing a successful result', async () => {
  const execute = (
    _file: string,
    _args: string[],
    options: { timeout: number },
  ) => {
    execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeout: options.timeout,
      stdio: 'ignore',
    });
  };
  expect(() =>
    verifyStage(root, 'application', { execute, timeout: 50 }),
  ).toThrow('Signature verification timed out for application');
  expect(await readJSON(join(root, 'application/verified.json'))).toBeNull();
});

test('verification rejects unknown stages before launching PowerShell', () => {
  const execute = jest.fn();
  expect(() => verifyStage(root, 'other', { execute })).toThrow(
    'Unknown signing stage',
  );
  expect(execute).not.toHaveBeenCalled();
});

test.each(['application', 'uninstaller', 'installer'] as const)(
  'pauses %s packaging until the verified signed bytes are returned',
  async (stage) => {
    const name = stageFiles(version)[stage];
    const file = join(
      buildOutput,
      stage === 'application' ? 'win-unpacked' : '',
      name,
    );
    await writeFile(file, 'unsigned executable');
    const pending = signFile(file, {
      root,
      buildOutput,
      version,
      policy,
      timeout: 2000,
      interval: 1,
    });
    let completed = false;
    pending.then(
      () => {
        completed = true;
      },
      () => {},
    );
    const directory = join(root, stage);
    const request = await waitFor(
      () => readJSON(join(directory, 'request.json')),
      2000,
      1,
    );
    expect(request).toMatchObject({
      stage,
      fileName: name,
      sha256: await digest(file),
    });
    expect(await readFile(join(directory, 'unsigned', name), 'utf8')).toBe(
      'unsigned executable',
    );
    expect(await readFile(file, 'utf8')).toBe('unsigned executable');
    expect(completed).toBe(false);
    await mkdir(join(directory, 'signed'));
    const signed = join(directory, 'signed', name);
    await writeFile(signed, 'signed executable');
    await writeJSON(join(directory, 'verified.json'), {
      policy,
      stage,
      fileName: name,
      sha256: await digest(signed),
    });
    await pending;
    expect(await readFile(file, 'utf8')).toBe('signed executable');
    expect(await readJSON(join(directory, 'completed.json'))).toEqual({
      stage,
      sha256: await digest(signed),
    });
  },
);

test.each(['changed-input', 'changed-output', 'cancelled', 'wrong-policy'])(
  'a %s signing stage fails without replacing its destination',
  async (failure) => {
    const stage = 'application';
    const fileName = stageFiles(version)[stage];
    const file = join(buildOutput, 'win-unpacked', fileName);
    await writeFile(file, 'original');
    const pending = signFile(file, {
      root,
      buildOutput,
      version,
      policy,
      timeout: 2000,
      interval: 1,
    });
    // Attach rejection handling before publishing a result from the simulated external action.
    const rejected = expect(pending).rejects.toThrow();
    const directory = join(root, stage);
    await waitFor(() => readJSON(join(directory, 'request.json')), 2000, 1);
    await mkdir(join(directory, 'signed'));
    const signed = join(directory, 'signed', fileName);
    await writeFile(signed, 'signed');
    const sha256 = await digest(signed);
    if (failure === 'changed-input') await writeFile(file, 'newer contents');
    if (failure === 'changed-output') await writeFile(signed, 'tampered');
    if (failure === 'cancelled')
      await writeJSON(join(root, 'abort.json'), { cancelled: true });
    await writeJSON(join(directory, 'verified.json'), {
      stage,
      fileName,
      sha256,
      policy: failure === 'wrong-policy' ? 'release-signing' : policy,
    });
    await rejected;
    expect(await readFile(file, 'utf8')).toBe(
      failure === 'changed-input' ? 'newer contents' : 'original',
    );
    expect(await readJSON(join(directory, 'completed.json'))).toBeNull();
  },
);

test('rejects an executable outside the declared packaging destination', async () => {
  const file = join(root, 'MKEditor.exe');
  await writeFile(file, 'unrelated');
  await expect(
    signFile(file, { root, buildOutput, version, policy }),
  ).rejects.toThrow('destination');
  expect(await readFile(file, 'utf8')).toBe('unrelated');
  await expect(
    signFile(join(buildOutput, 'other.exe'), {
      root,
      buildOutput,
      version,
      policy,
    }),
  ).rejects.toThrow('Unexpected executable');
});

test('a signing timeout leaves the original executable intact', async () => {
  const file = join(buildOutput, 'win-unpacked/MKEditor.exe');
  await writeFile(file, 'unsigned');
  await expect(
    signFile(file, {
      root,
      buildOutput,
      version,
      policy,
      timeout: 10,
      interval: 1,
    }),
  ).rejects.toThrow('Timed out');
  expect(await readFile(file, 'utf8')).toBe('unsigned');
});

async function finishedPackage() {
  const names = stageFiles(version);
  for (const stage of stages) {
    const directory = join(root, stage);
    await mkdir(directory);
    const file = join(
      buildOutput,
      stage === 'application' ? 'win-unpacked' : '',
      names[stage],
    );
    await writeFile(file, `signed ${stage}`);
    const report = {
      policy,
      stage,
      fileName: names[stage],
      sha256: await digest(file),
      fingerprint: 'certificate',
      subject: 'CN=MKEditor Test',
      timestamp: true,
    };
    await writeJSON(join(directory, 'verified.json'), report);
    await writeJSON(join(directory, 'completed.json'), {
      stage,
      sha256: report.sha256,
    });
  }
  const installer = join(buildOutput, names.installer);
  const checksum = createHash('sha512')
    .update(await readFile(installer))
    .digest('base64');
  await writeFile(
    join(buildOutput, 'latest.yml'),
    `version: ${version}\nfiles:\n  - url: ${names.installer}\n    sha512: ${checksum}\nsha512: ${checksum}\n`,
  );
  await writeFile(`${installer}.blockmap`, 'final blockmap');
  await writeFile(
    join(buildOutput, 'win-unpacked/resources/app-update.yml'),
    'provider: github\npublisherName:\n  - "CN=MKEditor Test"\n',
  );
  return { installer, checksum };
}

test('checks the final signed installer hashes and publisher before allowing artifact upload', async () => {
  await finishedPackage();
  const reports = await verifyFinalMetadata(root, version, policy);
  expect(reports.map((report: { stage: string }) => report.stage)).toEqual(
    stages,
  );
});

test.each([
  'stale-hashes',
  'changed-installer',
  'wrong-publisher',
  'mixed-certificates',
  'missing-stage',
  'wrong-policy',
])('rejects a completed package with %s', async (failure) => {
  const { installer, checksum } = await finishedPackage();
  if (failure === 'stale-hashes')
    await writeFile(
      join(buildOutput, 'latest.yml'),
      `files:\n  - sha512: ${checksum}\nsha512: wrong\n`,
    );
  if (failure === 'changed-installer')
    await writeFile(installer, 'changed after signing');
  if (failure === 'wrong-publisher')
    await writeFile(
      join(buildOutput, 'win-unpacked/resources/app-update.yml'),
      'publisherName:\n  - "CN=Other"\n',
    );
  if (failure === 'mixed-certificates') {
    const report = await readJSON(join(root, 'installer/verified.json'));
    await writeJSON(join(root, 'installer/verified.json'), {
      ...report,
      fingerprint: 'different',
    });
  }
  if (failure === 'missing-stage')
    await rm(join(root, 'uninstaller/completed.json'));
  if (failure === 'wrong-policy') {
    const report = await readJSON(join(root, 'installer/verified.json'));
    await writeJSON(join(root, 'installer/verified.json'), {
      ...report,
      policy: 'release-signing',
    });
  }
  await expect(verifyFinalMetadata(root, version, policy)).rejects.toThrow();
});

test.each(['develop', 'main', 'v5.2.0', 'v5.3.0', 'v6.0.0-beta.1'])(
  'allows reusable test signing on %s',
  (branch) => {
    expect(
      signingPolicy({
        MKEDITOR_SIGNPATH_POLICY: 'test-signing',
        GITHUB_REPOSITORY: 'versyxdigital/mkeditor',
        GITHUB_REF: `refs/heads/${branch}`,
      }),
    ).toBe('test-signing');
  },
);

test.each([
  {
    policy: 'release-signing',
    repository: 'versyxdigital/mkeditor',
    ref: 'refs/heads/develop',
  },
  {
    policy: 'release-signing',
    repository: 'versyxdigital/mkeditor',
    ref: 'refs/heads/v5.3.0',
  },
  {
    policy: 'test-signing',
    repository: 'versyxdigital/mkeditor',
    ref: 'refs/tags/v5.3.0',
  },
  {
    policy: 'test-signing',
    repository: 'a-fork/mkeditor',
    ref: 'refs/heads/main',
  },
  {
    policy: undefined,
    repository: 'versyxdigital/mkeditor',
    ref: 'refs/heads/main',
  },
])(
  'rejects signing outside the declared policy and branch ($policy, $ref)',
  (input) => {
    expect(() =>
      signingPolicy({
        MKEDITOR_SIGNPATH_POLICY: input.policy,
        GITHUB_REPOSITORY: input.repository,
        GITHUB_REF: input.ref,
      }),
    ).toThrow();
  },
);

test('main uses release-signing explicitly without a test-signing fallback', () => {
  expect(
    signingPolicy({
      MKEDITOR_SIGNPATH_POLICY: 'release-signing',
      GITHUB_REPOSITORY: 'versyxdigital/mkeditor',
      GITHUB_REF: 'refs/heads/main',
    }),
  ).toBe('release-signing');
});

test('a test-signed package cannot pass release verification', async () => {
  await finishedPackage();
  await expect(
    verifyFinalMetadata(root, version, 'release-signing'),
  ).rejects.toThrow();
});

interface WorkflowStep {
  uses?: string;
  with?: Record<string, string>;
}

interface SigningWorkflow {
  on: { push: { branches: string[] } };
  jobs: Record<string, { env?: Record<string, string>; steps: WorkflowStep[] }>;
}

function workflow(name: string): SigningWorkflow {
  // Parse the real YAML with the dependency already used by electron-builder.
  const result = execFileSync(
    process.execPath,
    [
      '-e',
      "process.stdout.write(JSON.stringify(require('js-yaml').load(require('node:fs').readFileSync(process.argv[1], 'utf8'))))",
      join(__dirname, '../.github/workflows', name),
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(result) as SigningWorkflow;
}

test('the public release collects only finished installers and the web build', () => {
  const downloads = workflow('release.yml').jobs.release.steps.filter((step) =>
    step.uses?.startsWith('actions/download-artifact@'),
  );
  const selected = (name: string) =>
    downloads.some((step) => {
      const options = step.with ?? {};
      return (
        options.name === name ||
        (options.pattern !== undefined && matchesGlob(name, options.pattern))
      );
    });
  for (const name of ['installer-win', 'installer-linux', 'web-editor'])
    expect(selected(name)).toBe(true);
  for (const name of [
    'signpath-unsigned-application',
    'signpath-unsigned-uninstaller',
    'signpath-unsigned-installer',
    'signpath-release-diagnostics',
    'mkeditor-windows-TEST-SIGNED',
  ])
    expect(selected(name)).toBe(false);
});

test.each([
  {
    file: 'signpath-test.yml',
    job: 'windows',
    policy: 'test-signing',
    branch: 'develop',
  },
  {
    file: 'release.yml',
    job: 'build',
    policy: 'release-signing',
    branch: 'main',
  },
])(
  '$file uses the matching signing policy on all packaging stages',
  (input) => {
    const config = workflow(input.file);
    expect(config.on.push.branches).toEqual([input.branch]);
    const job = config.jobs[input.job];
    expect(job.env?.MKEDITOR_SIGNPATH_POLICY).toBe(input.policy);
    const signing = job.steps.filter(
      (step) => step.uses === './.github/actions/signpath-stage',
    );
    expect(signing.map((step) => step.with?.stage)).toEqual([
      'application',
      'uninstaller',
      'installer',
    ]);
    expect(
      signing.every((step) => step.with?.['signing-policy'] === input.policy),
    ).toBe(true);
  },
);
