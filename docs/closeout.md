# Deliver audit-tools

1. In the task checkout with Node.js 22.14 or newer, run `npm ci --ignore-scripts`
   and `npm run verify`. Stop on any type or test failure.
2. Run `node src/cli.mjs bench demo`. Expect eight pairs, both methods finding
   the report omission, only file-first finding the utility omission and no
   pending judgments or failed attempts.
3. Before pushing the committed checkout, run
   `bash .github/pack-and-test.sh "$(mktemp -d)"` in Bash (Git Bash on Windows).
   Require a successful external install, both executable names, the command
   fixture and the installed benchmark demo. Use a fresh directory for each run.
4. Push the reviewed branch and open a PR against `main`. Wait for `checks`
   on that head, including the Linux packed install. Stop if the head changes
   or a required check fails. Land through the PR and verify its merged state,
   the remote `main` commit and successful push CI.
5. Confirm the reviewed work is on `main` before retiring the clean task
   worktree. Leave release publication to a separately authorized release.
