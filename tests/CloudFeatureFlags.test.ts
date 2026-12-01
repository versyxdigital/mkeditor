/** @jest-environment node */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudService } from '../src/app/lib/cloud/CloudService';
import { GoogleDrive } from '../src/app/lib/cloud/GoogleDrive';
import type { CloudPersistence } from '../src/app/lib/cloud/CloudStore';
import type { CloudCommand } from '../src/app/interfaces/Cloud';
import { WebCloudService } from '../src/browser/core/cloud/WebCloudService';
import {
  browserAuth,
  browserOwnership,
  MemoryCloudStorage,
} from './utils/webCloud';
import { featureFlags, writeFeatureFlags } from '../scripts/feature-flags.cjs';
import { webCloudRegistration } from '../scripts/web-cloud-registration.cjs';

const blockedCommands: CloudCommand[] = [
  {
    action: 'add',
    name: 'Drive',
    clientId: 'custom.apps.googleusercontent.com',
    clientValue: 'custom-value',
    authorize: true,
  },
  { action: 'connect', connectionId: 'drive' },
  { action: 'test', connectionId: 'drive' },
  { action: 'list', connectionId: 'drive', folderId: 'root' },
  { action: 'drives', connectionId: 'drive' },
  { action: 'open', connectionId: 'drive', itemId: 'file' },
  {
    action: 'save',
    connectionId: 'drive',
    accountId: 'account',
    itemId: 'file',
    validator: '"1"',
    content: 'draft',
    operationId: 'save',
  },
  {
    action: 'create',
    connectionId: 'drive',
    accountId: 'account',
    folderId: 'root',
    name: 'draft.md',
    content: 'draft',
    operationId: 'create',
  },
  {
    action: 'createFolder',
    connectionId: 'drive',
    accountId: 'account',
    folderId: 'root',
    name: 'folder',
    operationId: 'folder',
  },
  {
    action: 'move',
    connectionId: 'drive',
    accountId: 'account',
    itemId: 'file',
    sourceFolderId: 'root',
    folderId: 'folder',
    operationId: 'move',
  },
  {
    action: 'reconcile',
    connectionId: 'drive',
    accountId: 'account',
    operationId: 'save',
  },
  {
    action: 'reconcileItem',
    connectionId: 'drive',
    accountId: 'account',
    operationId: 'move',
  },
];

test('builds default to Drive disabled and require an explicit valid opt-in', () => {
  expect(featureFlags({})).toEqual({ googleDrive: false });
  expect(featureFlags({ MKEDITOR_ENABLE_GOOGLE_DRIVE: 'true' })).toEqual({
    googleDrive: true,
  });
  expect(featureFlags({ MKEDITOR_ENABLE_GOOGLE_DRIVE: 'false' })).toEqual({
    googleDrive: false,
  });
  expect(() => featureFlags({ MKEDITOR_ENABLE_GOOGLE_DRIVE: 'yes' })).toThrow();
  expect(
    webCloudRegistration({
      MKEDITOR_WEB_GOOGLE_CLIENT_ID: 'invalid-but-disabled',
      MKEDITOR_WEB_DROPBOX_APP_KEY: 'dropbox-key',
      MKEDITOR_REQUIRE_WEB_CLOUD: 'true',
    }),
  ).toEqual({ googleClientId: '', dropboxAppKey: 'dropbox-key' });
});

test('main-process build output replaces an earlier opt-in with the disabled default', () => {
  const root = mkdtempSync(join(tmpdir(), 'mkeditor-features-'));
  try {
    writeFeatureFlags(root, { MKEDITOR_ENABLE_GOOGLE_DRIVE: 'true' });
    const output = join(root, 'dist/app/config/features.json');
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({
      googleDrive: true,
    });
    writeFeatureFlags(root, {});
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual({
      googleDrive: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('desktop disables saved and custom Drive access while keeping data and Dropbox', async () => {
  const saved = [
    {
      id: 'drive',
      name: 'Existing Drive',
      clientId: 'fixture.apps.googleusercontent.com',
      clientValue: 'fixture-value',
      status: 'connected' as const,
      accountId: 'account',
      credential: 'encrypted-existing-token',
    },
  ];
  let records: ReturnType<CloudPersistence['load']> = [...saved];
  const decrypt = jest.fn();
  const openBrowser = jest.fn();
  const store: CloudPersistence = {
    load: () => records,

    save: (value) => {
      records = value;
    },

    available: async () => true,
    encrypt: jest.fn(),
    decrypt,
  };
  const drive = new GoogleDrive();
  const authorize = jest.spyOn(drive, 'beginAuthorization');
  const service = new CloudService(
    store,
    openBrowser,
    () => {},
    drive,
    null,
    undefined,
    { dropboxRegistration: { clientId: 'dropbox-key', clientValue: '' } },
  );
  try {
    expect(await service.state()).toMatchObject({
      googleDriveEnabled: false,
      googleDriveAvailable: false,
      dropboxAvailable: true,
      connections: [],
    });
    for (const command of blockedCommands)
      expect(
        await service.handle({ requestId: 'blocked', command }),
      ).toMatchObject({ ok: false, error: 'configuration' });
    expect(records).toEqual(saved);
    expect(decrypt).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(openBrowser).not.toHaveBeenCalled();
    expect(
      await service.handle({
        requestId: 'dropbox',
        command: { action: 'add', provider: 'dropbox', name: 'Dropbox' },
      }),
    ).toMatchObject({
      ok: true,
      state: { connections: [{ provider: 'dropbox' }] },
    });
    expect(records[0]).toEqual(saved[0]);
  } finally {
    service.dispose();
  }
});

test('browser blocks Drive before authorization and retains pending draft content for re-enabling', async () => {
  const storage = new MemoryCloudStorage();
  const auth = browserAuth().auth;
  auth.prepare = jest.fn(async () => {});
  const connection = {
    id: 'drive',
    name: 'Existing Drive',
    clientId: 'fixture.apps.googleusercontent.com',
    clientValue: '',
    status: 'reauthorize',
    accountId: 'account',
  };
  storage.setItem(
    'mkeditor-cloud-connections',
    JSON.stringify({ version: 1, connections: [connection] }),
  );
  const cloud = new WebCloudService(() => {}, {
    storage,
    auth,
    ownership: browserOwnership(),
  });
  const operation = {
    operationId: 'save',
    connectionId: 'drive',
    accountId: 'account',
    itemId: 'file',
    kind: 'save' as const,
    content: 'unsaved text',
    validator: '"1"',
  };
  try {
    await cloud.recovery.saveOperations([operation]);
    expect(await cloud.state()).toMatchObject({
      googleDriveEnabled: false,
      googleDriveAvailable: false,
      connections: [],
    });
    expect((await cloud.state()).pendingOperations).toBeUndefined();
    for (const command of blockedCommands)
      expect(
        await cloud.handle({ requestId: 'blocked', command }),
      ).toMatchObject({ ok: false, error: 'configuration' });
    expect(auth.beginAuthorization).not.toHaveBeenCalled();
    expect(auth.reserveAuthorization).not.toHaveBeenCalled();
    expect(auth.prepare).not.toHaveBeenCalled();
    expect((await cloud.recovery.load()).operations).toEqual([operation]);
    expect(
      JSON.parse(storage.getItem('mkeditor-cloud-connections')!),
    ).toMatchObject({ connections: [connection] });
  } finally {
    cloud.dispose();
  }
  const enabled = new WebCloudService(() => {}, {
    storage,
    auth: browserAuth().auth,
    ownership: browserOwnership(),
    googleDriveEnabled: true,
  });
  try {
    expect(await enabled.state()).toMatchObject({
      googleDriveEnabled: true,
      connections: [{ id: 'drive' }],
      pendingOperations: [{ operationId: 'save' }],
    });
  } finally {
    enabled.dispose();
  }
});
