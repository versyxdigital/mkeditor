# MKEditor Google OAuth production approval action plan

Prepared 26 November 2026 for branch `v5.2.0`, commit `de1b693`, application version `5.2.0`.

Google's email of 25 November 2026 concerns project **oval-bricolage-288409**, project number **644490424518**. This plan covers all 26 checks in the attached four-page PDF, including the desktop application and the new browser integration.

The Drive features and much of the public privacy information are already in place. The main outstanding work is confirming the project's configuration, resolving AI and storage protection questions, obtaining Google's CASA decision, and providing a current demonstration. Do not confirm that the whole checklist is complete until those actions are resolved.

## What is already in place

- Both desktop and web can connect read-only, browse existing folders and open Markdown files. Users separately enable editing to save documents, create files and folders, and move supported My Drive documents. Shared drives remain read-only.
- Both clients use the same scope selection in [GoogleDriveClient.ts](../../src/app/lib/cloud/GoogleDriveClient.ts):

  | User action       | Scopes requested                                                                             |
  | ----------------- | -------------------------------------------------------------------------------------------- |
  | Connect read-only | `https://www.googleapis.com/auth/drive.readonly`                                             |
  | Enable editing    | `https://www.googleapis.com/auth/drive.readonly` and `https://www.googleapis.com/auth/drive` |

- Desktop authorisation uses the system browser and PKCE. Desktop tokens and cloud recovery snapshots use OS-backed encryption. Browser tokens stay in memory; browser connection metadata and document recovery data persist locally.
- The [homepage](https://versyx.digital/mkeditor/), [privacy policy](https://versyx.digital/mkeditor/privacy/) and [web editor](https://versyx.digital/mkeditor/web/) returned HTTP 200 without signing in on 26 November 2026. This confirms public page access, not a completed live OAuth test.
- The published policy describes Drive data access, editing, optional AI transfers, storage, retention and deletion. It already contains an affirmative **Limited Use** statement. There is no need to add a duplicate statement.

## 1 Confirm the project and scopes in Google Cloud

Owner: Chris. Complete in [Google Cloud Console](https://console.cloud.google.com/).

- [ ] Select **oval-bricolage-288409** and confirm that the Drive API is enabled.
- [ ] Confirm that Branding identifies **MKEditor** and **Versyx Digital**, with the correct logo, monitored support/developer contacts, homepage and privacy URL. Confirm ownership of `versyx.digital` and its authorised-domain entry.
- [ ] Confirm the exact submitted scope list in **Data Access** and **Verification Center** against the two production scopes above. Do not add Gmail, Photos, Data Portability or unrelated profile scopes.
- [ ] Check every OAuth client under this project, including development tools. The separate `verify-drive-precondition.cjs` utility requests `drive.file` as well as read-only access. Use a separate development project for that utility, or explicitly account for it with the reviewer; do not present its extra grant as a normal MKEditor feature.
- [ ] Confirm that the desktop registration belongs to the submitted project. The web client supplied for MKEditor has project-number prefix `644490424518`, but the Console must confirm both registrations.
- [ ] Confirm **External / In production** for the submitted public app, as Google's email requests. Publishing status and verification approval are separate.

| Client  | Configuration to confirm                                                                                                                                                                                                                                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop | Application type **Desktop app**. System-browser consent returns to a temporary `127.0.0.1` loopback port. Do not configure it as a website client.                                                                                                     |
| Web     | Application type **Web application**. Production JavaScript origin: `https://versyx.digital`, without `/mkeditor/web/`. Google's current browser token flow does not use MKEditor's Dropbox callback page or require a web client secret in the bundle. |

### Scope justification to paste

> MKEditor lets users browse their existing Google Drive folders and open Markdown files to read and edit.
>
> The drive.readonly scope lets users browse folders and read documents without allowing changes. If they choose Enable editing, MKEditor requests the drive scope to save existing documents, create Markdown files and folders, and move Markdown documents within My Drive.
>
> MKEditor has its own folder browser. Users can browse existing folders and open documents that they have never used with MKEditor before. The drive.file scope alone would limit access to files already authorised for the app and would require changing this workflow. Metadata-only access would not let MKEditor read document text.
>
> Requests go directly between MKEditor and Google. Users choose which documents to open or save. MKEditor does not offer remote file deletion.

Google recommends `drive.file` with Google Picker where possible. Keeping the current browser of existing folders requires a clear justification; acceptance remains Google's decision. See [Drive scope guidance](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).

## 2 Resolve AI data sharing before confirming compliance

Owner: Chris for the product decision; implementation work follows the agreed decision.

Full remote documents are excluded from automatic active-file context. That is useful protection, but it does not exclude every transfer: selected Drive text can enter context, the `get_selection` tool reads the editor selection, and users can paste text or share a local copy. The browser editor has no AI Assistant; these paths concern desktop.

The current provider choices do not establish that every possible transfer meets Google's checklist:

| Route         | Position to resolve                                                                                                                                                                                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI API    | [OpenAI documents no training by default, with an opt-in exception](https://developers.openai.com/api/docs/guides/your-data). Confirm the applicable account settings and terms for any permitted Drive-data route.                                                                                      |
| ChatGPT plan  | [Personal-plan Codex conversations may be used to improve models unless training is turned off](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan). MKEditor does not verify that account preference. Its `store: false` option is not proof of a no-training arrangement. |
| Anthropic API | [Anthropic documents no training by default for commercial products, with exceptions for permitted data sharing](https://privacy.claude.com/en/articles/7996868-is-my-data-used-for-model-training). Confirm the applicable terms and settings.                                                          |
| Ollama        | Local processing and a user-configured remote endpoint are different cases. An arbitrary remote operator's data practices are unknown.                                                                                                                                                                   |

- [ ] Decide which, if any, AI routes may receive Google-derived content. Confirm the proposed boundary with Google where needed.
- [ ] Enforce that boundary across selection sharing, assistant tools, local copies and conversation history. User consent alone does not override Google's prohibition on general model training.
- [ ] Align the privacy wording with the allowed routes and retain the relevant provider terms/settings as evidence.

Google's [Workspace user-data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy#limited-use-of-user-data) covers derived data as well as the original document. Do not claim that opening a local copy removes those obligations.

## 3 Confirm storage protection and finish the privacy disclosures

Owner: implementation and policy review by Chris, with Google's reviewer or assessor resolving applicability questions.

The privacy policy accurately distinguishes desktop encryption from browser storage. However, disclosure alone does not demonstrate compliance with Google's protection requirements. Desktop connection labels are stored outside the encrypted token value; browser recovery records contain document text without application-level encryption.

- [ ] Explain this architecture to Google or the assessor and confirm the required protection for persisted account metadata, browser drafts and local copies. Change storage behaviour or protection where required before claiming compliance. Do not assume browser storage is encrypted on every user's device.
- [ ] Add explicit wording about **aggregated and anonymised Google data**. The current policy does not expressly address it. If none is generated or collected, confirm that and state it; otherwise describe the actual access, use, recipients and retention.
- [ ] Check retention/deletion instructions in both modes: disconnect/removal clears credentials, not open documents; saved-session clearing and unresolved-operation retention are separate; browser site-data clearing removes browser recovery data. Keep AI conversation copies and provider-held copies accounted for.
- [ ] Review the disclosure immediately before connecting. The toolbar can launch OAuth directly, while the longer explanation is mainly in Connections settings and the editing prompt. Provide a brief in-flow explanation of data access/use and relevant sharing before consent; a privacy-policy link alone is insufficient.
- [ ] Apply any agreed wording to both the [repository privacy page](../privacy.html) and the website's `public/mkeditor/privacy/index.html`, then check the published policy.

Google's [security and disclosure requirements](https://developers.google.com/workspace/workspace-api-user-data-developer-policy#be-secure) address encryption at rest, secure transmission and disclosure during normal use. Document existing protections and the unresolved browser-storage question for the assessor.

## 4 Get a clear CASA determination

Owner: Chris and Google's verification team.

**CASA** means Cloud Application Security Assessment. Google's email asks for an authorised third-party assessment and annual recertification. Its [restricted-scope guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification#security-assessment) ties assessment requirements to access through third-party servers.

MKEditor's Drive requests go directly from the device/browser to Google, but the optional desktop AI transfers must also be disclosed. Static hosting alone does not settle this question.

- [ ] Send Google the architecture and AI-flow description and request written confirmation of the applicable assessment requirements. Treat the email's CASA item as outstanding unless Google confirms otherwise.
- [ ] If required, follow Google's assessor/tier instructions, complete remediation and obtain the required assessment evidence. Schedule renewal against the assessment approval date.
- [ ] If Google confirms an exception, retain that confirmation with the submission. Open-source status and passing application tests are not assessment evidence.

### Clarification reply you can send now

Reply in the existing verification email thread; this is a draft, not a message already sent.

> Hello,
>
> We are reviewing your checklist for MKEditor, project oval-bricolage-288409 (644490424518). The application supports desktop and browser-based Google Drive access. Drive requests go directly between the user's device/browser and Google; we do not operate a document-processing backend.
>
> Desktop credentials and cloud recovery snapshots use OS-backed encryption. Browser access tokens stay in memory, while account metadata and document recovery copies are stored in the browser. The desktop application also has optional AI features through which selected or copied document text can be sent to the user's chosen provider. We are reviewing those transfer paths and provider data-use terms before confirming compliance.
>
> Please confirm the CASA requirements for this architecture, including any applicable client-only exception, and the required protection for browser recovery data. If an assessment is required, please advise the applicable tier and next steps.
>
> We will provide the updated demonstration and remaining evidence when these checks are complete.
>
> Regards,
> Chris Rowles
> Versyx Digital / MKEditor

## 5 Prepare reviewer access and a fresh video

Owner: Chris. Recording can be assisted, but Google sign-in remains an interactive account action.

- [ ] Make the review build and website description consistent. The live product page still identifies a **v5.0 release preview**, while this review targets **v5.2.0**. Clearly identify the build under review and provide its download/staging URL.
- [ ] Follow the email's instruction to keep new unverified scope usage out of unrestricted production traffic. The current registration checks enable sign-in when configured; they are not a Google-approval gate. Use a controlled review/staging deployment and follow Google's instructions if the unverified-user cap requires another recording project.
- [ ] Provide these navigation steps: open MKEditor → storage dropdown beside the menu → **Connect with Google**, or **Manage connections → Connect with Google**. Then select the account in the dropdown. Use **Enable editing** in Connections before demonstrating writes.
- [ ] Explain that MKEditor has no separate login or required payment. Reviewers use Google authorisation with their own account. Supply a suitable authorised test environment if requested; do not send personal Google passwords, API keys or tokens.

Record the following in English, using disposable documents:

1. Show the MKEditor version and the desktop application's actual integration entry point.
2. Start read-only sign-in. Show the complete Google consent screen with every requested scope expanded and readable.
3. Browse existing folders and open a Markdown document.
4. Choose **Enable editing**. Show the additional consent screen and its complete scope descriptions.
5. Edit and save a document. Open or refresh that file in Google Drive and show the changed text there.
6. Create a folder and a Markdown file in MKEditor, then show both in Google Drive. Demonstrate a supported move and its resulting location. Explain that MKEditor offers no remote delete command despite Google's broad consent description.
7. Show the browser editor's separate Google authorisation workflow, including read-only connection and editing consent. Demonstrate a browser edit and its saved result in Drive.
8. If AI use of Google data remains supported, demonstrate the approved disclosure/control flow using harmless sample text.

- [ ] Upload the video to **public or unlisted YouTube**, as this email specifically requests. Check playback while signed out. A private video or local file path is insufficient.
- [ ] Use the old `out/google-review/MKEditor-Google-Verification-2026-11-23.mp4` only as reference material. It predates web support; the existing recording notes also mention an extra verifier `drive.file` grant.

Google's [demo guidance](https://support.google.com/cloud/answer/13804565?hl=en) requires every OAuth workflow and the matching scopes. The new browser client therefore needs coverage as well as desktop.

## Checklist coverage

These are all 26 items from the supplied email. “Supported” describes the present implementation or published wording, not Google's approval.

| Google checklist item                                 | Current position and remaining action                                                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Least Privilege                                    | **Action:** justify the existing-folder workflow and consider Google's narrower-scope alternative; section 1.                                     |
| 2. Production-Ready                                   | **Action:** use the final review build and control public exposure of unverified scopes; section 5.                                               |
| 3. Scope Justification                                | **Prepared:** review and submit the justification in section 1.                                                                                   |
| 4. Accessible Hosting                                 | **Action:** provide public/unlisted YouTube and verify signed-out playback.                                                                       |
| 5. Consent Screen Visibility                          | **Action:** record English consent with every scope expanded.                                                                                     |
| 6. Scope Matching                                     | **Console check:** production requests use two Drive scopes; isolate/account for the verifier's extra scope.                                      |
| 7. Scope Functionality                                | **Supported; demonstrate:** read-only browsing plus the separately authorised editing features.                                                   |
| 8. Source Account Impact                              | **Action:** show saved text, creations and moves in Google Drive itself. No delete demonstration is needed for a command MKEditor does not offer. |
| 9. Live Apps                                          | **Action:** follow Google's staging instructions; confirm the submitted project's In production status.                                           |
| 10. Active Test Credentials                           | **Access check:** no MKEditor login; provide review-build access and any requested test environment.                                              |
| 11. Zero Authentication Blockers                      | **Supported by product design:** no required payment or MKEditor phone verification. Confirm a reviewer can complete the Google flow.             |
| 12. Clear Integration Access                          | **Supported:** toolbar connection actions and Connections settings; supply the navigation steps above.                                            |
| 13. Data Access                                       | **Mostly covered:** raw document, metadata and account access are disclosed; clarify aggregated/anonymised data.                                  |
| 14. Data Use                                          | **Mostly covered:** editing, preview and recovery are disclosed; clarify derived-data use and the AI boundary.                                    |
| 15. Data Transfer                                     | **Action:** finish the provider-specific AI review and resulting disclosures.                                                                     |
| 16. Data Protection                                   | **Action:** resolve browser/plaintext metadata protection and document the accepted controls.                                                     |
| 17. Data Retention & Deletion                         | **Mostly covered:** confirm the published instructions and any changes required by sections 2–3.                                                  |
| 18. Prohibited Data Use                               | **Policy commitment present:** confirm all permitted Google-data uses match it, including AI.                                                     |
| 19. Prohibited Data Transfer                          | **Action:** user-controlled transfer alone does not establish an allowed recipient/use.                                                           |
| 20. Prohibited AI/ML Model Training                   | **Action:** resolve provider/account training conditions and enforce the agreed boundary.                                                         |
| 21. Prohibited Transfer to Third-Party AI/ML Services | **Action:** include ChatGPT plan access and arbitrary remote Ollama endpoints in the review.                                                      |
| 22. Limited Use Compliance Statement                  | **Present:** retain the published statement and ensure the implementation supports it.                                                            |
| 23. Allowed vs. Prohibited Use Cases                  | **Supported:** MKEditor is a user-facing document productivity editor. Explain this category in the submission.                                   |
| 24. Data Portability Prominent Disclosure             | **Not applicable:** MKEditor requests Drive scopes, not Data Portability APIs.                                                                    |
| 25. Data Portability User Benefit                     | **Not applicable:** same reason; say so in the response rather than adding scopes.                                                                |
| 26. CASA                                              | **Outstanding:** obtain Google's determination and complete the required assessment/renewal process.                                              |

## Evidence to send when ready

- [ ] Product, privacy, review-build and public/unlisted video links.
- [ ] Exact scope list, justifications and desktop/web client inventory.
- [ ] Confirmed review access instructions and any approved staging arrangements.
- [ ] Final explanation of Google-data storage, AI transfers and retention/deletion.
- [ ] CASA evidence or Google's written exception, and any requested follow-up information.
- [ ] Reply directly to the existing verification thread or update the Console request, as the email instructs. State any remaining open items instead of asserting blanket completion.

## Implementation references

- [Shared Drive API and scope selection](../../src/app/lib/cloud/GoogleDriveClient.ts), [desktop OAuth](../../src/app/lib/cloud/GoogleDrive.ts) and [browser OAuth](../../src/browser/core/cloud/WebCloudAuth.ts).
- [Desktop credential storage](../../src/app/lib/cloud/CloudStore.ts), [desktop recovery encryption](../../src/app/lib/cloud/CloudRecoveryStore.ts), [browser account storage](../../src/browser/core/cloud/WebCloudStore.ts) and [browser recovery storage](../../src/browser/core/cloud/WebCloudRecoveryStore.ts).
- [Assistant context access](../../src/browser/core/AssistantContextSource.ts), [assistant tools](../../src/browser/core/AssistantTools.ts), [remote-file context exclusion](../../src/browser/core/FileManager.ts) and [provider request handling](../../src/app/lib/AppAssistant.ts).
- [Privacy source](../privacy.html), [web deployment guide](web-cloud.md) and [earlier verification guide and recording notes](google-verification.md).
- Primary checklist: **Gmail - [Action Needed] Your Google APIs Verification Request.pdf**, email dated 25 November 2026, pages 1–4. Console settings, assessment status and video submission still require maintainer confirmation.
