# Windows signing with SignPath

SignPath Foundation approved MKEditor's OSS organization on 1 December 2026. The application and installer artifact configurations are configured, and GitHub holds the CI submitter token as the repository Actions secret `SIGNPATH_API_TOKEN`.

| Setting                             | Value                                  |
| ----------------------------------- | -------------------------------------- |
| Organization ID                     | `adb3da88-3c4a-4ed8-bc07-edaceab3ff3f` |
| Project slug                        | `mkeditor`                             |
| Application configuration           | `mkeditor-windows-application`         |
| Installer/uninstaller configuration | `mkeditor-windows-installer`           |
| Development signing policy          | `test-signing`                         |
| Production signing policy           | `release-signing`                      |

The token's CI user needs Submitter permission on `test-signing` for development builds and on `release-signing` for production builds. It does not need administrator privileges. The project is linked to GitHub.com as its trusted build system. See [SignPath's GitHub integration](https://docs.signpath.io/trusted-build-systems/github).

## Run the first test

Review and push the signing setup on `develop`. The [Windows test signing workflow](../.github/workflows/signpath-test.yml) runs on every push to `develop`, including merges from feature branches. This allows its first run before the workflow exists on the default branch. Once available there, **Actions → Windows test signing → Run workflow** also permits `develop`, `main`, and version branches such as `v5.3.0` or `v6.0.0`. No version tag is needed.

All jobs run on GitHub-hosted runners. The workflow checks formatting, lint and tests, then compiles the application. SignPath may request approval in its dashboard according to the configured test policy. Three signing requests are made, one per executable. Failed signing or verification stops packaging. The job uploads a short-lived `mkeditor-windows-TEST-SIGNED` artifact and diagnostics; it does not create a GitHub release or publish files to an existing release.

## Branch and release flow

Feature branches merge into `develop`, where test signing produces internal installers. Merging `develop` into `main` triggers the existing [release workflow](../.github/workflows/release.yml). Its Windows build now uses `release-signing` for all three stages and requires signatures that Windows already trusts. Release signing is rejected outside `main`, and no test policy or unsigned fallback is allowed. Linux and web builds retain their existing packaging.

Before merging into `main`, the release certificate must be issued, the `release-signing` policy must be valid, and the CI user must have Submitter permission on it. Complete the hosted development test first. If production signing or verification fails, the dependent draft-release job cannot run. The existing version-tag check still prevents rebuilding a version already tagged.

The release job downloads only artifacts named `installer-*` and `web-editor`. SignPath's unsigned inputs and diagnostic artifacts are excluded, so they cannot overwrite the signed installer or appear as release assets. The signed installer, its blockmap and its matching update metadata are uploaded together. Only the final release job has permission to write repository releases.

## Packaging stages

1. Electron-builder edits the application resources and calls the custom signing hook for `MKEditor.exe`.
2. The hook stages that single file at the root of an Actions artifact and waits. The workflow uploads it, submits it to SignPath with the application configuration, retrieves the signed file, and verifies its signature and timestamp before the hook replaces the original.
3. Electron-builder creates its NSIS uninstaller. The same exchange signs `mkeditor-setup-<version>.__uninstaller.exe` using the installer configuration before it is embedded in the installer.
4. Electron-builder assembles and signs `mkeditor-setup-<version>.exe` using the installer configuration. It then generates update hashes and the blockmap from those final bytes.
5. The final check requires all three stages, the same certificate across them, unchanged signed executables, the matching updater publisher, and matching SHA-512 hashes in `latest.yml`.

The [isolated builder configuration](../scripts/signpath/electron-builder.cjs) preserves the normal NSIS and GitHub updater settings. After application signing, it records the verified certificate's subject in `app-update.yml` before packaging. The local `npm run make-installer` command retains its existing behavior and does not use this CI signing handoff. Redistributed upstream executables such as Electron's elevation helper are excluded from this project's signing requests.

The [packaging worker](../scripts/signpath/run.cjs) runs in the background on the Windows runner so the official SignPath action can execute between packaging stages. It receives no SignPath API token. Local files coordinate the exchanges; each request is version- and path-bound, and the hook rejects changed inputs or signed files that no longer match their verification report. Timeouts and cleanup stop an unfinished worker.

## Test certificate verification

The test policy normally uses a self-signed certificate. For `test-signing` only, the [verification script](../scripts/signpath/verify.ps1) temporarily adds that public certificate to the disposable runner's **Local Machine** trusted-root store, verifies Authenticode and the timestamp, then removes it in `finally`. This requires administrator access on the hosted runner and avoids the interactive confirmation shown by the Current User root store. For `release-signing`, it never adds certificates and requires existing Windows trust. It requires a GitHub-hosted runner and does not modify trust on a developer's PC or inside the installer. The requested policy must match the packaging session and all three verification reports; later stages must also use the same certificate as the application stage. A test certificate issued by a private CA needs its test trust chain configured explicitly rather than weakening verification. See [SignPath's test-certificate guidance](https://signpath.io/knowledge-base/test-certificates).

Each verification process runs noninteractively with progress messages and a three-minute timeout. A timeout fails the workflow instead of leaving packaging waiting indefinitely. If the process is forcibly terminated before its cleanup runs, the temporary trust ends when GitHub disposes of the runner VM.

Test-signed output is for internal verification. Production readiness still requires the issued release certificate, the first real hosted signing run, and the code-signing policy and Foundation attribution required by [the programme](https://signpath.org/terms). Do not change the test policy into a production fallback. Windows signing remains independent of Google's OAuth/CASA requirements.

## Local checks and remaining verification

`tests/WindowsSigning.test.ts` exercises the packaging handoff, original-file preservation on failure, cancellation, timeouts, final installer hashes and publisher binding using local fixtures. It does not contact SignPath. The builder configuration can be validated against the installed electron-builder schema. Actual remote signing and Windows certificate verification must be confirmed by the hosted workflow after the changes are pushed; the repository secret cannot be read from this local checkout.
