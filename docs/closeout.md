# Deliver audit-tools

Closeout includes publishing a release and reinstalling it globally on the
owner's machine unless the owner limits delivery. Use `VERSION` below for
the new package version without the leading `v`.

1. Check the latest GitHub release and `npm view audit-tools dist-tags.latest`.
   Choose an unused version. Run `npm version VERSION --no-git-tag-version --ignore-scripts`
   and update both pinned `npx` examples in the README. Include the manifest,
   lockfile and README in the reviewed PR.
2. In the task checkout with Node.js 22.14 or newer, run `npm ci --ignore-scripts`
   and `npm run verify`. Stop on any type or test failure.
3. Run `node src/cli.mjs bench demo`. Expect eight pairs, both methods finding
   the report omission, only file-first finding the utility omission and no
   pending judgments or failed attempts.
4. Before pushing the committed checkout, run
   `bash .github/pack-and-test.sh "$(mktemp -d)"` in Bash (Git Bash on Windows).
   Require a successful external install, both executable names, the command
   fixture and the installed benchmark demo. Use a fresh directory for each run.
5. Push the reviewed branch and open a PR against `main`. Wait for `checks`
   on that head, including the Linux packed install. Stop if the head changes
   or a required check fails. Land through the PR and verify its merged state,
   the remote `main` commit and successful push CI.
6. Confirm the merge commit is still the remote `main` tip and its package
   version matches `VERSION`. Publish a stable GitHub release with
   `gh release create vVERSION --target MERGE_SHA --title "audit-tools vVERSION" --notes-file NOTES`.
   Use the full merge SHA and a release notes file describing changes since
   the last tag and any migration steps. Verify the tag points to that commit.
7. Wait for the [publish-package workflow](../.github/workflows/publish-package.yml)
   on that release. It publishes the tested tarball to npm. Require a successful
   publish job and confirm `npm view audit-tools@latest version --prefer-online`
   returns `VERSION`. If resuming, check the existing tag, run and npm version
   before retrying any publication step.
8. On the owner's machine run `npm install --global audit-tools@VERSION --ignore-scripts`.
   Check `npm ls --global audit-tools --depth=0` for the exact version. Outside
   the checkout run `audit-code --help`, `audit-tools coordinate --help` and
   `audit-tools bench demo`. Verify the same eight pairs as in step 3 before
   retiring the clean task worktree.
