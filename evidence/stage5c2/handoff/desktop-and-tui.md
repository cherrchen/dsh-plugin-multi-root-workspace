# Desktop / TUI handoff

These lanes are **NOT_RUN** on the evidence host; do not substitute a browser, a
container, or a mock for the native Desktop/TUI host.

## Real Desktop
1. Use an isolated OS user or a disposable `HOME` and a distinct `DSH_HOME`; never
   point this lane at the maintainer's real Desktop profile.
2. Start the real Desktop app, install
   `dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz` through its
   plugin manager, select the unscoped bundle, and restart the app.
3. Record `--dump-config`, the process command line, the profile directory, and
   the restart guidance shown to the user. Verify the Native `ctx.fs`/`ctx.sandbox`
   constructors and the `/multi-root status` output.
4. Toggle Desired Mode to enhanced, exit through the app's normal quit path,
   run `bin/activate.mjs` then `bin/launch-enhanced.mjs`, and verify the branded
   providers and an actual tool allow/deny.

## Pinned TUI
- Launcher: installed `@deepseek-harness-tui/dsh-tui@0.20.2` at source pin
  `cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0`.
- Run `evidence/stage5c2/harness/run-host.mjs`? No: use the real TUI launcher in a
  real PTY (`node-pty` + `@xterm/headless`), as in
  `../dsh-multi-root-workspace-lab/experiments/SP-28B/scripts/tui-pty-driver.mjs`.
- The final evidence scripts are `scenario-verify.json` and
  `scenario-follower.json` under the TUI evidence run; rerun them against the
  final tarball and record the driver log.

## PTY positive confinement
The candidate's host composition measured `terminal_open` as `UNKNOWN_TOOL`
(`dsh-base`) and, with the terminal backend mounted for the harness,
`NO_BACKEND` or `session "..." is already owned by an active write handle`.
Those are measured blockers, not passes. A real PTY lane must:
- mount `@deepseek-ai/dsh-terminal`, `dsh-terminal-bash`, `dsh-tool-terminal`;
- open a shell owned by a live agent session without a conflicting write handle;
- prove `terminal_send` writes inside a granted extra root and fails outside,
  before and after revoke.
