# Releasing Web Film

Only the SDK, CLI, original example, skill and required notices belong in the npm package. Keep all film repositories and screenings outside release jobs.

## Prepare a change

1. Run `npm ci`, then `npm run changeset`. Include the English change note and intended version bump with the implementation. Changesets uses main as the base branch.
2. Run `npm run format:check`, `npm test` and `npm run test:render`. Recheck actual browser and native projects locally, including reverse seeks, held poses, a small edit, cached audio replacement and failed delivery. Record OS, encoder and missing tests.
3. On push to main with a changeset, Prepare release runs versioning and lockfile synchronization on a new branch derived from the source SHA. The organization restricts pull requests created by the Actions token. Use the review link in its job summary or run `npm run release:pr -- <branch>` as an authorized maintainer with GitHub CLI. The command checks the head, changed paths and any existing PR. Rerun Prepare release on current main if it advanced.
4. Check the version, changeset removal, changelog, lockfile and package tests in the PR. Merge a release PR only when publication is authorized. A successful Check on the merged main commit triggers Publish. It verifies that exact SHA belongs to a merged release PR from the same repository, rebuilds the checked revision and targets that revision for the GitHub release. Other pushes, forks and PR checks cannot authorize an automatic upload. Keep the npm environment restricted to main.

## Release candidates

Use `npm run changeset -- pre enter rc` once to start a candidate series. Commit the generated pre.json with a change note. While this file selects prerelease mode, each new note advances the candidate. Changesets moves consumed notes into .changeset/pre. Keep these notes for the stable changelog. Review the exact candidate version before merging the release PR. With separate stable release authorization, run `npm run changeset -- pre exit`, review the retained notes and commit the mode change. Check that the resulting PR targets the intended stable version.

## Publish and recover

Publish checks and packs once on a hosted runner without publishing rights. It compares the actual archive with the build and explicit file list. A fresh project installs that archive, imports each public entry, calls both forms of init, renders native frames and checks zero-frame reuse. A separate job in the main-only `npm` environment verifies the archive digest, publishes with GitHub OIDC and compares npm integrity. Only the last job may write a GitHub release.

The stable tag is `latest`. Publish candidates with `next`. On the first publication npm also assigned `latest` to `0.3.0-rc.0` and refused to delete the tag. Pin the exact candidate until the first stable release. Verify both tags with `npm dist-tag ls @finisveld/web-film`. For a dry rehearsal dispatch Publish from main with an empty version. To retry a merged release, rerun its main push Check so Publish verifies the original merge again. For a deliberately approved manual retry supply the exact version on main. Existing versions must have identical integrity. Never overwrite a release or move the stable tag backwards. Recover a bad version with a new patch and temporarily pin known-good versions in consumers.

## Bootstrap

Use Node 24 and npm 11.15 or newer for release administration. An npm owner with 2FA must bootstrap a new scoped package once. Use the verified archive, an explicit tag and public access. No account token belongs in GitHub secrets. The registry may briefly expose a `0.0.0-stage` placeholder while it processes the package. Wait for the real version and verify its integrity before retrying. After the first version exists, bind the exact workflow to the repository when ready for the first automated release.

```sh
npm trust github @finisveld/web-film --repo finisveld/web-film --file publish.yml --env npm --allow-publish
npm trust list @finisveld/web-film
```

A new binding needs its first successful OIDC publication within two days. Recheck the [npm trusted publisher guide](https://docs.npmjs.com/trusted-publishers/) before use. If it expires, review the existing configuration with the owner before replacing it. Do not issue a new version just to exercise a binding.
