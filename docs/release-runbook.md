# release runbook

This runbook covers desktop downloads and source archives on GitHub. The package is private; do not publish it to npm. The Desktop packages workflow builds Windows NSIS installers and portable EXEs, Linux AppImages and macOS DMGs on their native operating systems.

Core CI still runs on every push and pull request, including website changes because the root lint command checks them. Desktop packages skips branch pushes and pull requests only when every changed file is under `docs/` or `website/`, is `README.md`, or is `.github/workflows/docs.yml`. Application code, dependencies, assets and packaging workflow changes still run all three native jobs. Tag pushes bypass path filtering, and manual desktop runs remain available. If desktop jobs become required branch checks, revisit the path filters so documentation-only pull requests do not wait for checks that never start.

## release candidate

The candidate is **2.2.7**, with [release notes](releases/2.2.7.md). It fixes scoring, CSV formula guard, history analysis/concurrency/helper recovery, scanner resume/cancellation, and storage recovery bugs, and ships the overhauled documentation site along with the unreleased 2.2.6 QA fixes. **2.2.5** remains the published release until this candidate passes review and native package checks. **2.2.1** was withdrawn and **2.2.6** was tagged without a published release; their tags remain fixed. Do not reuse any existing tag.

Use the existing tag convention without a `v` prefix. Desktop installers start at `2.0.1`; `2.0.0` contains source archives only, and `1.0.2` contains the legacy Python executable. Publish only after authorization, resolved review findings and green CI on the pinned main commit.

## prepare

1. Run `jj status` and preserve unrelated changes. Use a clean working copy based on main.
2. Fetch main with `jj git fetch --remote origin --branch main`.
3. Record the exact main commit:

   ```sh
   jj log -r 'main@origin' --no-graph -T 'commit_id ++ "\n"'
   ```

4. Check that package and lockfile versions agree:

   ```sh
   node --input-type=module -e 'import fs from "node:fs"; const p=JSON.parse(fs.readFileSync("package.json")); const l=JSON.parse(fs.readFileSync("package-lock.json")); if(p.version!==l.version || p.version!==l.packages[""].version) throw new Error("Version mismatch"); console.log(p.version);'
   ```

5. Confirm that the intended tag does not already exist locally or remotely. Never move an existing release tag.

   ```sh
   git tag --list 2.2.7
   git ls-remote --tags origin refs/tags/2.2.7
   gh release list --repo Microck/vapora
   ```

6. Read the final notes and README against the current commands, defaults and verification evidence. Preserve historical branches and the old release.

## verify the source download

Use a disposable directory. Export only the candidate's tracked files; exclude `.env`, installed dependencies, build outputs and local run data. Include the lockfile, assets, desktop scripts, tests and vendored lint-plugin license.

For a committed candidate, create an archive from its exact commit:

```sh
VAPORA_RELEASE_COMMIT=REPLACE_WITH_REVIEWED_MAIN_COMMIT

git archive --format=tar.gz --prefix=vapora-2.2.7/ \
  --output=/tmp/vapora-2.2.7-source.tar.gz "$VAPORA_RELEASE_COMMIT"
```

Extract it into a fresh directory and run:

```sh
npm ci
npm run verify
npm run build:history
VAPORA_BROWSER=/path/to/chrome npm run test:e2e
npm start -- --help
```

Python 3.10+ is required for the one-time history runtime build. Desktop packaging freezes the helper and bundles Chromium outside ASAR; installed and portable downloads require neither Python nor a separately installed browser. An installed Chrome/Chromium executable is required for browser E2E. Do not weaken or skip failed checks. Confirm the archive contains no API key or local `.env` file.

## verify user workflows

- Start the browser with `npm start -- serve --root /path/to/fresh-data`. Check the printed loopback address, API-key entry, target lookup, settings, Results and Exports before selecting a run.
- Use the local provider fixtures for cancellation, restart/resume, denied keys, private profiles, provider errors, history and real downloads. Record fixture evidence separately from live Steam evidence.
- If provider behavior changed, run an authorized live scan with depth 1 and a five-account cap. Inspect names/avatars, coverage, exports and the absence of API keys in saved artifacts. Do not reuse old sample data as live proof.
- If desktop behavior or dependencies changed, check native launch, active-scan close/checkpoint/restart/resume, window controls and output folders on each supported platform. Core CI is not proof of native desktop behavior.
- Check screenshots against the current app, and update captures when visible behavior changes. Use fixture identities for public screenshots.

Earlier source-launch evidence is in [e2e-verification.md](e2e-verification.md). Desktop CI must test each actual download, separately from source-launch checks. It silently installs the Windows installer EXE, launches the portable EXE directly, extracts the Linux AppImage and mounts the macOS DMG, then runs `npm run test:desktop` against their packaged executable and `app.asar`. This checks bundled dependencies/assets, the native history helper and browser outside ASAR, automatic history loading from current paginated HTTP fixtures, isolated fresh storage, a fixture scan, exports, native window operations and shutdown. Never attach a platform download whose native job failed. The portable check moves the EXE and `Vapora-data` together, then reopens the saved run and downloads all its exports without repeating Steam requests. Portable builds use electron-builder's stock silent launcher with `portable.useZip: true`, which extracts directly rather than staging and copying a 7z payload. Keep the existing 30-second startup assertion and verify all four launches; do not bring back a custom launcher or a visible extraction window. Record live Steam evidence separately from fixture checks.

Do not present generated source archives as installers. Publisher signing and notarization are not configured; retain that notice in README and release notes. Do not disable OS security settings as an installation step.

## publish

Proceed only after explicit approval of the tag and notes, all findings are resolved, and CI is green on the exact release commit.

1. Identify the successful Desktop packages run for the exact candidate commit with `gh run list --repo Microck/vapora --workflow desktop.yml --commit "$VAPORA_RELEASE_COMMIT"`. All three native jobs must pass. Download its artifacts with `gh run download RUN_ID --repo Microck/vapora --dir /tmp/vapora-desktop-downloads`. Inspect filenames, architecture and package version; exclude unpacked folders and debug files.
2. Confirm the remote main commit still equals `VAPORA_RELEASE_COMMIT`. If it changed, review and verify the new candidate rather than silently tagging a different commit.
3. Confirm commit/tag identity is `Microck <contact@micr.dev>`.
4. Create an annotated tag at the pinned commit. Git is used here because Jujutsu does not create annotated tags:

   ```sh
   git -c user.name=Microck -c user.email=contact@micr.dev tag -a 2.2.7 \
     "$VAPORA_RELEASE_COMMIT" -F docs/releases/2.2.7.md
   git push origin refs/tags/2.2.7
   ```

5. Wait for core CI and Desktop packages CI triggered by the new tag to pass on the pinned commit. Download that tag run's verified artifacts into `/tmp/vapora-desktop-downloads`. Compute `SHA256SUMS.txt` from the exact EXE, AppImage and DMG bytes, using their basenames. Confirm there are four tested downloads: Windows x64 installer and portable EXEs, Linux x64 AppImage, and macOS ARM64 DMG. Publish a normal GitHub release with those files attached from the start:

   ```sh
   gh release create 2.2.7 \
     /tmp/vapora-desktop-downloads/*/*.exe \
     /tmp/vapora-desktop-downloads/*/*.AppImage \
     /tmp/vapora-desktop-downloads/*/*.dmg \
     /tmp/vapora-desktop-downloads/SHA256SUMS.txt \
     --repo Microck/vapora --verify-tag \
     --title 'vapora 2.2.7' --notes-file docs/releases/2.2.7.md --latest
   ```

6. GitHub also provides the source ZIP and tar.gz. Do not publish an empty source-only release while waiting for desktop builds. Do not attach the legacy executable, replace existing public assets with `--clobber`, publish to npm or mark the release as a prerelease.

## verify after publishing

1. Confirm the release is published, not a draft, and points to the intended tag:

   ```sh
   gh release view 2.2.7 --repo Microck/vapora \
     --json url,tagName,isDraft,isPrerelease,publishedAt,assets
   git ls-remote --tags origin refs/tags/2.2.7 'refs/tags/2.2.7^{}'
   ```

2. Verify the annotated tag's peeled commit equals `VAPORA_RELEASE_COMMIT`.
3. Download a public source archive for the tag into a fresh directory. Repeat the source checks above against the actual public download.
4. Confirm both core and desktop tag CI passed. Download each attached installer and verify its checksum against `SHA256SUMS.txt` and the tested CI artifact. Check the release has both installer and portable EXEs, an AppImage and a DMG before calling it complete. Report a failed or incomplete platform check honestly.
5. Verify main points to the released commit and the protected historical `legacy` branch remains at `a42279957cebe997a609f19da77bc13167be7205`. Previously removed feature branches must not be recreated.
6. Report the release URL, tagged commit, completed checks and outstanding platform limits.

## recover from a publishing problem

- If a tag push or release creation fails, inspect remote tag and release state before retrying. A pushed tag with no release can use the same verified tag when creating the release.
- If an incorrect release is already public, leave its tag fixed. Record the problem, correct the app or documentation, and publish a new patch version after review and approval.
- If storage failed during an app run, fix disk space or permissions. Resume incomplete scans; use `npm start -- analyze RUN_ID --root DIRECTORY` to regenerate exports from a saved checkpoint.
