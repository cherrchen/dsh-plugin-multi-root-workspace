# Web Owner + TUI Follower handoff

Status: **BLOCKED** on the evidence host. Do not record this as PASS.

## Why blocked

The pinned `@deepseek-harness-tui/dsh-tui@0.20.2` launcher hard-codes its DSH
profile name `dsh-tui` (`PROFILE = 'dsh-tui'` in `bin/dsh-tui.js`). The DSH Web
profile and the TUI profile are separate profile directories and therefore
separate Core Stores. A Web host started from the `web` profile cannot be the
owner of the `dsh-tui` Store, and a TUI follower cannot attach across Stores.
The host also has no model credential, so an in-TUI model tool call cannot be
driven without a real provider request.

## Reproducible lane for a host that can satisfy the prerequisites

1. Create one isolated `DSH_HOME`; install the final candidate into a **single**
   profile that can host both the Web app and the pinned TUI, or use a TUI build
   whose launcher accepts an explicit profile name. Keep one Store.
2. Install the candidate tarball:

   ```sh
   DSH --profile p add dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz
   ```

3. Start the Web host as the Core owner with the harness control overlay:

   ```sh
   node evidence/stage5c2/harness/run-host.mjs \
     --home "$DSH_HOME" --profile p \
     --control "$CONTROL" --dsh-bin "$DSH"
   ```

   Confirm `ready.json` reports `running.role=owner`.

4. Start the pinned TUI against the **same** `DSH_HOME` and profile. Its
   `follower-probe.mjs` must report `attached=true` and the same `storeId`.

5. From the Web owner, add a root (`inherit` and `read-write` variants), then:
   - assert the TUI `/multi-root status` and follower probe see the new
     revision;
   - invoke a real tool in the TUI (requires a model credential) and record the
     allow result;
   - revoke from the Web owner;
   - assert the TUI/follower revision and that the same real tool is denied.

Record the raw JSON, PTY transcript, revisions, artifact SHA-256 and every
absolute path under the isolated `DSH_HOME`. A split Host lane is not a
substitute for this chain.
