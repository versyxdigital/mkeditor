import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import registration from './google-drive-registration.cjs';
import dropbox from './dropbox-registration.cjs';
import features from './feature-flags.cjs';

export const __filename = fileURLToPath(import.meta.url);
export const __dirname = path.resolve(path.dirname(__filename), '..');

export function cleanDir(directory) {
  if (fs.existsSync(directory)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function execTask(command) {
  try {
    execSync(command, { stdio: 'inherit' });
  } catch (error) {
    console.error(`Error executing: ${command}`);
    process.exit(1);
  }
}

export function compileApp() {
  execTask('npx tsc -p src/app/tsconfig.json');
  features.writeFeatureFlags();
  const configured = registration.writeGoogleDriveRegistration();
  const dropboxConfigured = dropbox.writeDropboxRegistration();
  console.log(
    dropboxConfigured
      ? 'Dropbox public app key included.'
      : 'Dropbox registration not configured; default sign-in disabled.',
  );
  console.log(
    configured
      ? 'Google Drive Desktop registration included.'
      : 'Google Drive registration not configured; default sign-in disabled.',
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('Cleaning previous distribution...');
  cleanDir(path.join(__dirname, 'dist', 'app'));

  console.log('Compiling app from src/app...');
  compileApp();
}
