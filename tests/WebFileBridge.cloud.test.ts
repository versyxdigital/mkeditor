import { WebFileBridge } from '../src/browser/core/WebFileBridge';
import type {
  SessionPayload,
  SessionRestoreEnvelope,
} from '../src/browser/interfaces/Session';
import { remoteDocumentPath } from '../src/app/interfaces/Cloud';
import { WebCloudRecoveryStore } from '../src/browser/core/cloud/WebCloudRecoveryStore';
import { CloudError } from '../src/app/lib/cloud/CloudError';
import { WebCloudService } from '../src/browser/core/cloud/WebCloudService';
import { logger } from '../src/browser/util';

jest.mock('../src/browser/core/HTMLExporter', () => ({
  HTMLExporter: { webExport: jest.fn(), pdfWebExport: jest.fn() },
}));

const document = {
  connectionId: 'connection',
  accountId: 'account',
  connectionName: 'Drive',
  item: {
    id: 'item',
    name: 'remote.md',
    kind: 'markdown' as const,
    parents: ['root'],
    validator: '"1"',
    editable: true,
  },
  content: 'remote draft',
};
const remotePath = remoteDocumentPath(document);
const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
const bridges: WebFileBridge[] = [];
let grantOwnership: boolean;

function payload(
  path: string,
  content: string,
  includeRemote = true,
): SessionPayload {
  return {
    version: 3,
    workspaceRoot: null,
    activeFile: includeRemote ? remotePath : path,
    tabs: [
      { path, name: path, viewState: null, untitledContent: content },
      ...(includeRemote
        ? [
            {
              path: remotePath,
              name: 'remote.md',
              viewState: null,
              remote: { document, dirty: true, baseline: 'remote baseline' },
            },
          ]
        : []),
    ],
  };
}

async function openBridge(
  shouldConfirmUnload?: (checkpointWritten: boolean) => boolean,
) {
  const bridge = new WebFileBridge();
  bridges.push(bridge);
  let restored: SessionRestoreEnvelope | undefined;
  bridge.receive('from:session:restore', (value: SessionRestoreEnvelope) => {
    restored = value;
  });
  await bridge.bootstrap(shouldConfirmUnload);
  return { bridge, restored: restored! };
}

beforeEach(() => {
  localStorage.clear();
  grantOwnership = true;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (
        _name: string,
        _options: unknown,
        callback: (lock: unknown) => unknown,
      ) => Promise.resolve(callback(grantOwnership ? { name: 'cloud' } : null)),
    },
  });
});

afterEach(() => {
  bridges.splice(0).forEach((bridge) => bridge.dispose());
  jest.restoreAllMocks();
  if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
  else Reflect.deleteProperty(navigator, 'locks');
});

test('legacy text migration preserves existing remote drafts before writing its replacement checkpoint', async () => {
  const recovery = new WebCloudRecoveryStore(localStorage);
  const saved = payload('untitled-1', 'unused');
  saved.tabs = saved.tabs.filter((tab) => tab.remote);
  recovery.saveSessionSync(saved);
  localStorage.setItem('mkeditor-content', 'legacy draft');
  const { restored } = await openBridge();
  expect(restored.session?.tabs.map((tab) => tab.path)).toEqual([
    'untitled-1',
    remotePath,
  ]);
  expect(restored.session?.tabs[0].untitledContent).toBe('legacy draft');
  expect(restored.session?.tabs[1].remote?.document.content).toBe(
    'remote draft',
  );
  expect(recovery.loadSync().session).toMatchObject({
    tabs: [{ untitledContent: 'legacy draft' }, { remote: { document } }],
  });
  expect(localStorage.getItem('mkeditor-content')).toBeNull();
});

test.each([
  { remote: true, independentLocalCopy: false, recoverable: true },
  { remote: false, independentLocalCopy: false, recoverable: false },
  { remote: true, independentLocalCopy: true, recoverable: false },
])(
  'checks recovery before leaving after a failed local commit (%j)',
  async ({ remote, independentLocalCopy, recoverable }) => {
    const first = await openBridge((checkpointWritten) => !checkpointWritten);
    first.bridge.send(
      'to:session:save',
      payload('untitled-1', 'before', remote),
    );
    const previousLocal = localStorage.getItem('mkeditor-session')!;
    const acknowledgements = jest.fn();
    first.bridge.receive('from:session:saved', acknowledgements);
    const originalSet = Storage.prototype.setItem;
    const write = jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key, value) {
        if (key === 'mkeditor-session') {
          if (independentLocalCopy) {
            originalSet.call(
              this,
              key,
              JSON.stringify({
                ...JSON.parse(previousLocal),
                webCheckpointId: 'independent-checkpoint',
              }),
            );
          }
          throw new Error('quota');
        }
        originalSet.call(this, key, value);
      });
    const latestDraft = 'after local commit failure';
    first.bridge.receive('from:session:flush-request', () => {
      first.bridge.send(
        'to:session:save',
        payload('untitled-1', latestDraft, remote),
      );
    });
    expect(
      window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    ).toBe(recoverable);
    expect(acknowledgements).toHaveBeenCalledWith({ ok: false });
    if (!independentLocalCopy) {
      expect(localStorage.getItem('mkeditor-session')).toBe(previousLocal);
    }
    write.mockRestore();
    first.bridge.dispose();
    const next = await openBridge();
    expect(next.restored.session?.tabs[0].untitledContent).toBe(
      recoverable ? latestDraft : 'before',
    );
    expect(next.restored.session?.tabs[1]?.remote?.document.content).toBe(
      remote ? 'remote draft' : undefined,
    );
  },
);

test('logs cloud checkpoint codes without logging exception details or drafts', async () => {
  const { bridge } = await openBridge();
  const saved = payload('untitled-1', 'private draft');
  const error = Object.assign(new CloudError('cancelled'), {
    name: 'private-token',
    message: 'private-token private-provider-response',
    stack: 'private-token private-provider-response',
  });
  const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
  jest
    .spyOn(WebCloudService.prototype, 'saveSessionSync')
    .mockImplementationOnce(() => {
      throw error;
    });
  const acknowledged = jest.fn();
  bridge.receive('from:session:saved', acknowledged);
  bridge.send('to:session:save', saved);
  expect(acknowledged).toHaveBeenCalledWith({ ok: false });
  expect(log).toHaveBeenCalledWith('WebFileBridge.persistSession', {
    stage: 'cloud-checkpoint',
    name: 'CloudError',
    code: 'cancelled',
  });
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-/);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private draft');
  expect(localStorage.getItem('mkeditor-session')).toBeNull();
});

test.each([
  {
    key: 'mkeditor-session',
    method: 'getItem' as const,
    stage: 'local-checkpoint',
    name: 'SecurityError',
  },
  {
    key: 'mkeditor-cloud-recovery',
    method: 'setItem' as const,
    stage: 'cloud-checkpoint',
    name: 'QuotaExceededError',
  },
  {
    key: 'mkeditor-session',
    method: 'setItem' as const,
    stage: 'local-session',
    name: 'QuotaExceededError',
  },
  {
    key: 'mkeditor-session',
    method: 'setItem' as const,
    stage: 'local-session',
    name: 'SecurityError',
  },
])(
  'identifies a $stage failure caused by $name without exposing contents',
  async ({ key, method, stage, name }) => {
    const { bridge } = await openBridge();
    bridge.send('to:session:save', payload('untitled-1', 'previous draft'));
    const previous = localStorage.getItem('mkeditor-session');
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const failure = new DOMException(
      'private-token private-provider-response',
      name,
    );
    const original = Storage.prototype[method];
    const storage = jest
      .spyOn(Storage.prototype, method)
      .mockImplementation(function (
        this: Storage,
        itemKey: string,
        value?: string,
      ) {
        if (itemKey === key) throw failure;
        return original.call(this, itemKey, value!);
      });
    const acknowledged = jest.fn();
    bridge.receive('from:session:saved', acknowledged);
    bridge.send('to:session:save', payload('untitled-1', 'private draft'));
    expect(acknowledged).toHaveBeenCalledWith({ ok: false });
    expect(log).toHaveBeenCalledWith('WebFileBridge.persistSession', {
      stage,
      name: stage === 'cloud-checkpoint' ? 'CloudError' : name,
      ...(stage === 'cloud-checkpoint' ? { code: 'storage' } : {}),
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private/);
    storage.mockRestore();
    expect(localStorage.getItem('mkeditor-session')).toBe(previous);
  },
);

test.each([
  Object.assign(new Error('private message'), {
    name: 'private-token',
    stack: 'private stack',
  }),
  {
    name: 'private-token',
    code: 'private-token',
    body: 'private-provider-response',
  },
  'private-token',
])(
  'redacts unexpected exceptions while preserving failed-save acknowledgements (%#)',
  async (failure) => {
    const { bridge } = await openBridge();
    const log = jest.spyOn(logger, 'error').mockImplementation(() => {});
    jest
      .spyOn(WebCloudService.prototype, 'saveSessionSync')
      .mockImplementationOnce(() => {
        throw failure;
      });
    const acknowledged = jest.fn();
    bridge.receive('from:session:saved', acknowledged);
    bridge.send('to:session:save', payload('untitled-1', 'private draft'));
    expect(acknowledged).toHaveBeenCalledWith({ ok: false });
    expect(log).toHaveBeenCalledWith('WebFileBridge.persistSession', {
      stage: 'cloud-checkpoint',
      name: failure instanceof Error ? 'Error' : 'UnknownError',
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private/);
  },
);

test('an independent local checkpoint replaces stale local tabs without dropping the recovered cloud draft', async () => {
  const owner = await openBridge();
  owner.bridge.send(
    'to:session:save',
    payload('untitled-1', 'stale local draft'),
  );
  const remoteCheckpoint = localStorage.getItem('mkeditor-cloud-recovery');
  grantOwnership = false;
  const localOnly = await openBridge();
  localOnly.bridge.send(
    'to:session:save',
    payload('untitled-2', 'new local draft', false),
  );
  expect(localStorage.getItem('mkeditor-cloud-recovery')).toBe(
    remoteCheckpoint,
  );
  owner.bridge.dispose();
  localOnly.bridge.dispose();
  grantOwnership = true;
  const next = await openBridge();
  expect(next.restored.session?.tabs.map((tab) => tab.path)).toEqual([
    'untitled-2',
    remotePath,
  ]);
  expect(next.restored.session?.tabs[0].untitledContent).toBe(
    'new local draft',
  );
  expect(next.restored.session?.tabs[1].remote?.document.content).toBe(
    'remote draft',
  );
});

test.each([true, false])(
  'clears sessions without randomUUID and prevents stale saves with cloud ownership: %p',
  async (owned) => {
    grantOwnership = owned;
    const { bridge } = await openBridge();
    const saved = payload('untitled-1', 'draft', owned);
    bridge.send('to:session:save', saved);
    expect(localStorage.getItem('mkeditor-session')).not.toBeNull();
    const uuid = Object.getOwnPropertyDescriptor(crypto, 'randomUUID');
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: undefined,
    });
    try {
      const cleared = jest.fn();
      bridge.receive('from:session:cleared', cleared);
      const notification = new Promise<unknown>((resolve) => {
        bridge.receive('from:notification:display', resolve);
      });
      bridge.send('to:session:clear', null);
      expect(await notification).toEqual({
        status: 'success',
        key: 'notifications:session_cleared',
      });
      expect(cleared).toHaveBeenCalledWith({
        token: expect.stringMatching(/^clear-.+/),
      });
      expect(localStorage.getItem('mkeditor-session')).toBeNull();
      expect(
        new WebCloudRecoveryStore(localStorage).loadSync().session,
      ).toBeUndefined();
      bridge.send('to:session:save', saved);
      expect(localStorage.getItem('mkeditor-session')).toBeNull();
      bridge.dispose();
      const next = await openBridge();
      expect(next.restored.session).toBeNull();
    } finally {
      if (uuid) Object.defineProperty(crypto, 'randomUUID', uuid);
      else Reflect.deleteProperty(crypto, 'randomUUID');
    }
  },
);
