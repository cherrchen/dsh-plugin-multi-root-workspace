#!/usr/bin/env bash
# Stage 5C.2 native-Linux handoff (not a container, not WSL).
# Runs the same packed artifact and real DSH rc.5 host; records NOT_RUN->PASS/FAIL.
set -euo pipefail
: "${DSH_BIN:?set DSH_BIN to the pinned dsh 0.2.2-rc.5 executable}"
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
TARBALL=${1:-$ROOT/dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz}
RUN=${RUN_DIR:-$ROOT/.dsh-smoke/stage5c2/linux-native}
DH=${DSH_HOME:-$(mktemp -d /tmp/s5c2-linux.XXXXXX)}
export HOME="$RUN/home" DSH_HOME="$DH" STAGE5C2_LOG_DIR="$RUN/logs"
mkdir -p "$RUN/home" "$RUN/control" "$RUN/roots/primary" "$RUN/roots/extra" "$RUN/roots/deny" "$DH/profiles/p"
chmod 700 "$RUN/home" "$DH"
printf '{"name":"dsh-profile-p","private":true,"dependencies":{},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}\n' > "$DH/profiles/p/package.json"
printf '# linux handoff\n[]\n' > "$DH/profiles/p/cordis.patch.yml"
printf 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n' > "$DH/profiles/p/pnpm-workspace.yaml"
( cd "$DH"; "$DSH_BIN" plugin --profile p add "$TARBALL" )
node -e 'const fs=require("fs");const f=process.argv[1];const p=JSON.parse(fs.readFileSync(f,"utf8"));p.dsh.profile.bundles=["@deepseek-ai/dsh-base","dsh-plugin-multi-root-workspace"];fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$DH/profiles/p/package.json"
printf primary > "$RUN/roots/primary/p.txt"; printf extra > "$RUN/roots/extra/e.txt"; printf deny > "$RUN/roots/deny/d.txt"
node "$ROOT/evidence/stage5c2/harness/run-host.mjs" --home "$DH" --profile p --control "$RUN/control" --dsh-bin "$DSH_BIN" > "$RUN/logs/host.log" 2>&1 &
HOST=$!
for i in $(seq 1 60); do [ -f "$RUN/control/ready.json" ] && break; sleep 1; done
SEND="node $ROOT/evidence/stage5c2/harness/control-send.mjs $RUN/control"
$SEND '{"op":"agent-create","sessionId":"l1","cwd":"'"$RUN"'/roots/primary"}'
$SEND '{"op":"mgmt","mgmtOp":"grant","args":{"path":"'"$RUN"'/roots/extra","access":"read-write"}}'
$SEND '{"op":"tool","sessionId":"l1","name":"write","args":{"file_path":"'"$RUN"'/roots/extra/linux.txt","content":"linux"}}'
$SEND '{"op":"tool","sessionId":"l1","name":"write","args":{"file_path":"'"$RUN"'/roots/deny/linux.txt","content":"no"}}'
$SEND '{"op":"mgmt","mgmtOp":"revoke","args":{"path":"'"$RUN"'/roots/extra"}}'
kill -TERM "$HOST" 2>/dev/null || true
wait "$HOST" 2>/dev/null || true
echo "LINUX_NATIVE_RUN=$RUN"; echo "LINUX_NATIVE_DSH_HOME=$DH"
