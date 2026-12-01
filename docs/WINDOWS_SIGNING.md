# Windows release signing

Recommendation checked 29 November 2026: apply to [SignPath Foundation](https://signpath.org/apply) first. MKEditor is a maintained, released MIT project, so it is a plausible candidate for its free open-source programme. Acceptance and the artifact-signing policy need confirmation, including treatment of bundled Electron binaries.

The certificate publisher would be **SignPath Foundation**, rather than Versyx Digital. The programme requires MFA, assigned signing roles, approval of signing requests, and a published code-signing policy with attribution. These are application requirements, not changes already made to MKEditor's releases. See the [programme conditions](https://signpath.org/terms).

For an individual publishing from the UK under a trading name, Microsoft's Artifact Signing Public Trust service is currently unavailable: individual applicants must be in the US or Canada. UK organizations can apply. See [Microsoft's eligibility requirements](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart#prerequisites). If SignPath is unsuitable or an independently verified publisher identity is required, obtain a quote for an individual code-signing certificate with cloud/HSM signing and explicit GitHub Actions support. Confirm UK individual eligibility, displayed publisher name, and total certificate plus signing-service costs before purchasing.

## Fit with MKEditor's release process

One paid fallback to quote is [SSL.com's Individual Validation certificate](https://www.ssl.com/products/software-integrity/code-signing/iv/) with [eSigner](https://www.ssl.com/guide/esigner-pricing-for-code-signing/). Its published one-year certificate price is $129, plus $180/year for the entry annual cloud-signing plan: $309/year before tax at the prices checked above. That plan includes 240 signatures per year; packaging can consume several signatures per release. Individual validation displays the verified personal name. Confirm UK eligibility and the complete quote with the provider before ordering.

The existing [release workflow](../.github/workflows/release.yml) uses a Windows GitHub-hosted runner to package an NSIS installer with electron-builder 26, then publishes a draft GitHub release. electron-updater consumes its `latest.yml` metadata. Keep these distribution and update paths.

After the signing account and artifact policy are approved:

1. Add the provider's signing integration to the Windows packaging process. Sign and timestamp the application executable before packaging, and the NSIS installer/uninstaller at the correct packaging stages. SignPath has an [official GitHub Actions integration](https://github.com/SignPath/github-action-submit-signing-request); the exact requests and electron-builder hooks depend on the approved artifact policy.
2. Permit signing only for trusted release commits, with signing approval and credentials restricted to the release environment. Pin the signing action to a reviewed commit. Fail the release if a required signature cannot be produced.
3. Generate update hashes and blockmaps from the final signed installer. Signing an already published installer changes its bytes and invalidates existing update metadata. Configure updater signature verification against the actual certificate publisher, then test an upgrade from the previous release.
4. Verify the packaged executable and installer signatures, certificate chains and timestamps on Windows before uploading the final artifacts to the draft release. Exercise installation, update and uninstall on a clean Windows machine.

No certificate, signing credential, signing hook or signing service has been configured yet. macOS signing and notarization remain separate work.

## SmartScreen and the Store

Authenticode establishes publisher identity and detects changes to signed files. It does not guarantee that a new download immediately avoids SmartScreen warnings. Microsoft says EV certificates stopped providing an immediate reputation bypass in 2024; paying for EV solely for that purpose is unnecessary. See [Microsoft's signing comparison](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options).

Microsoft signs Store-distributed MSIX packages, but adopting that route would change MKEditor's packaging and update channel. Submitting the existing EXE installer to the Store still requires the publisher to sign it.

Windows signing does not replace Google's OAuth verification or a required CASA assessment. Drive remains controlled separately by the [build-time feature flag](../CONTRIBUTING.md#google-drive-build-configuration).
