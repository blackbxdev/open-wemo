# Release Process

This checklist is the release runbook for Open Wemo.

The current repo workflow is:

- day-to-day work lands on `develop`
- release candidates are merged to `main`
- CI runs on `main` / `master`
- a pushed tag matching `v*.*.*` triggers the GitHub release workflow
- GitHub release notes include commit subjects between the previous tag and the new tag, followed by macOS launch instructions

## Release Checklist

### 1. Stabilize the release branch

- [ ] Start from `develop`
- [ ] Pull the latest branch state
- [ ] Confirm the working tree is clean
- [ ] Review the commits that will go into the release
- [ ] Clean up noisy commit history before release if needed (squash fixups, avoid vague subjects, make commit titles user-facing)

```bash
git checkout develop
git pull origin develop
git status
git log --oneline origin/main..HEAD
```

Notes:

- The release workflow uses commit subjects to build the GitHub release notes, so commit titles matter.
- Good subjects: `Fix LED Mode reviving devices that are intentionally off`
- Bad subjects: `wip`, `fix stuff`, `debug`, `try again`

### 2. Update release-facing docs

- [ ] Update `README.md` for any user-visible changes
- [ ] Update API docs if endpoints or payloads changed (`docs/API.md`)
- [ ] Update protocol or architecture docs if behavior changed significantly
- [ ] Make sure contributor workflow is still accurate if the process changed (`CONTRIBUTING.md`)

For the current release, specifically verify the docs cover:

- LED Mode behavior
- standby threshold behavior
- any changed expectations for Insight devices

### 3. Bump versions consistently

- [ ] Choose the correct semver bump
- [ ] Update version in root package
- [ ] Update version in bridge package
- [ ] Update version in web package
- [ ] Re-check for any hard-coded version references that should match the release

Files to update:

- `package.json`
- `packages/bridge/package.json`
- `packages/web/package.json`

Versioning guide:

- patch: bug fixes, no breaking changes
- minor: new features, backward-compatible
- major: breaking changes

### 4. Run the full validation pass

- [ ] Install dependencies if needed
- [ ] Run typecheck
- [ ] Run lint
- [ ] Run tests
- [ ] Build and verify the Linux release file locally
- [ ] Confirm the cross-platform packaged E2E workflow verified the Windows and both macOS ZIPs before tagging

```bash
bun install
bun run typecheck
bun run lint
bun test
bun run build:linux
bun scripts/verify-artifacts.ts linux
```

Use the same runner types as `.github/workflows/release.yml` for native packaging checks.
Windows packaging uses `tar.exe` on Windows, where Bun can embed the icon.
Both macOS targets use `ditto` on macOS, with the release workflow using a native runner for each architecture.
Build the Apple Silicon release from the repository root with `bun run build:mac` on macOS with Go and Xcode command-line tools installed.
`scripts/compile-bridge.ts` compiles the pinned upstream tray helper for ARM64 because `systray2` ships only an Intel macOS helper.
Go is a build dependency for this target only, not a requirement for running the app.
Raw binaries for the E2E harness stay in `packages/bridge/dist/` and are not uploaded.
The build writes a local SHA-256 manifest for the generated release files in `packages/bridge/dist/release/`.

### 5. Do release-candidate smoke testing

- [ ] Launch the local build you intend to ship
- [ ] Verify the app starts cleanly
- [ ] Verify the most important changed behaviors manually
- [ ] Verify no obvious regressions in core flows

Suggested smoke-test areas:

- device discovery
- device on/off control
- Insight status reporting
- LED Mode toggle behavior
- standby threshold behavior
- timer flow if related code changed

### 6. Prepare the final release commit set

- [ ] Commit doc updates, version bumps, and release-prep changes
- [ ] Make sure the final commit set is understandable when read as release notes
- [ ] Push the final `develop` branch state

```bash
git add .
git commit -m "Prepare vX.Y.Z release"
git push origin develop
```

### 7. Merge to the release branch

- [ ] Merge `develop` into `main`
- [ ] Push `main`
- [ ] Wait for CI on `main` to pass before tagging

```bash
git checkout main
git pull origin main
git merge develop --no-ff -m "Merge develop for vX.Y.Z"
git push origin main
```

Current CI behavior from `.github/workflows/ci.yml`:

- lint/typecheck job
- test job
- Linux build verification job

### 8. Create and push the release tag

- [ ] Create an annotated semver tag
- [ ] Push the tag
- [ ] Confirm the release workflow starts

```bash
git tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin vX.Y.Z
```

Current release trigger from `.github/workflows/release.yml`:

- push tags matching `v*.*.*`

### 9. Verify the GitHub release output

- [ ] Confirm the GitHub release was created
- [ ] Confirm all four expected release assets are attached
- [ ] Confirm the release body reads well
- [ ] Edit the release text manually if the generated notes need cleanup or grouping

Expected artifacts:

- Windows x64: `open-wemo-*-windows-x64.zip` containing `open-wemo.exe`.
- macOS (Apple Silicon): `open-wemo-*-macos-arm64.zip` containing `Open Wemo.app`.
- macOS (Intel): `open-wemo-*-macos-x64.zip` containing `Open Wemo.app`.
- Linux x64: `open-wemo-*-linux-x64`, a raw executable to run after `chmod +x`.

Release note source:

- Generated from `git log PREV_TAG..HEAD --pretty=format:"- %s" --no-merges` and the macOS users section in `.github/workflows/release.yml`.

### 10. Post-release follow-through

- [ ] Smoke-test one downloaded release artifact from GitHub
- [ ] Confirm the version shown in shipped binaries matches the tag
- [ ] Open follow-up issues for anything intentionally deferred
- [ ] Sync your local branches back to the normal development flow

```bash
git checkout develop
git pull origin develop
```

## Quick Command Checklist

```bash
git checkout develop
git pull origin develop
git status
git log --oneline origin/main..HEAD

bun install
bun run typecheck
bun run lint
bun test
bun run build:linux
bun scripts/verify-artifacts.ts linux

git checkout main
git pull origin main
git merge develop --no-ff -m "Merge develop for vX.Y.Z"
git push origin main

git tag -a vX.Y.Z -m "Release vX.Y.Z"
git push origin vX.Y.Z
```

## Repo-Specific Reminders

- Keep commit subjects clean because they become release notes.
- Bump all three package versions together.
- Do not tag before CI passes on `main`.
- If the release includes user-visible behavior changes, update `README.md` in the same release.
- If the release includes protocol or API behavior changes, update the corresponding files in `docs/` before tagging.
