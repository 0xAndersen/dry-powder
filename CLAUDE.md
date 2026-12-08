# Working on this repository

Read `CONTRIBUTING.md` first. One rule comes before everything else.

**GitHub Actions only builds, tests, deploys and publishes this project. It never runs the venue.** Never put the
keeper, or any other service that runs around the clock or answers the public, on GitHub-hosted runners:

- no `schedule:` triggers;
- no workflow that starts another run (`gh workflow run`, the dispatches API, a job that calls `keeper.yml`);
- no tunnels or public endpoints from a runner;
- no force pushes;
- a short literal `timeout-minutes` on every job (60 at most, or up to 180 for a deploy marked
  `# actions-policy: long (why)`).

GitHub's terms for Actions rule these out, and misuse can get the owner's whole GitHub account suspended. The keeper
ran here around the clock until December 2026; never bring that back. `node .github/scripts/check-workflows.mjs`
checks every workflow, and CI runs it before anything else. Services belong on a host the owner controls.

Two more rules from the same lesson:

- The Live app is not hosted on GitHub Pages: Pages may not host a site that facilitates commercial transactions.
- Push in small, reviewed steps. Don't push many branches or start many workflow runs at once from automation.
