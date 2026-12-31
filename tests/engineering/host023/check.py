"""Darwin offline diagnostic only. Arguments: certification-runtimes, H10 pack, H archive."""
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import time
import shutil
import signal
import subprocess
import sys
import tempfile

runtime, pack, archive = map(lambda x: Path(x).resolve(), sys.argv[1:4])
deps = Path(sys.argv[4]).resolve() if len(sys.argv) == 5 else None
tui = runtime / 'tui/deepseek-harness-tui-dsh-tui-0.20.2.tgz'
modules = runtime / 'probe-rc5/node_modules'
cli = modules / '@deepseek-ai/dsh/lib/bin.js'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition):
    if not condition:
        raise SystemExit('invalid evidence or isolation')


require(sys.platform == 'darwin' and not sys.flags.optimize)
require(digest(tui) == 'f289a94805d4e233c64ff5faa3be3dc2f3652581bf73f0f906182ec3a7449ba3')
require(digest(cli) == '36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9')
require(digest(pack) == 'a4e08a8f5274048a804dae09ef7ecce415bc87972d6f6e9527b8a0bc249c6258')
require((modules / '.bin/dsh').resolve() == cli)
history = json.loads((archive / 'tui023native1798705864553.json').read_bytes())
pair = json.loads(history['pair'])
require(pair['tarballSha256'] == digest(tui) and history['status'] == 'fail')
require(not pair['pair']['persisted'] and not pair['pair']['complete'])
for row, phase, file in zip(history['transcripts'], ['initial', 'reopen'],
                            ['initial1798705864552.pty', 'reopen1798705864553.pty'], strict=True):
    require(row['phase'] == phase and row['safe'] and row['intact'])
    require(digest(archive / file) == row['sha256'] and pair['pair'][phase]['exitStatus'] == 0)
    print(json.dumps(dict(history=phase, sha256=row['sha256'], parts=row['parts'], exit=0,
                          persistedPair=False)), flush=True)

with tempfile.TemporaryDirectory(prefix='h023-', dir='/private/tmp') as tmp:
    base = Path(tmp)
    node = base / 'node'
    shutil.copyfile(shutil.which('node'), node)
    node.chmod(0o500)
    home = base / 'home'
    home.mkdir()
    work = base / 'workspace'
    work.mkdir()
    env = dict(HOME=str(home), DSH_HOME=str(home / '.dsh'), TMPDIR=tmp,
               PATH=f"{tmp}:{modules / '.bin'}:/usr/bin:/bin",
               DSH_TELEMETRY_DISABLED='1', npm_config_offline='true', DSH_TUI_LANG='en',
               DSH_TUI_BACKEND='dsh', DSH_MULTI_ROOT_COMPAT='enforce',
               DSH_PERMISSION_MODE='workspace-write', DSH_TUI_WORKSPACE_TARGET=str(work),
               DSH_TUI_NO_LAUNCHPAD='1', TERM='xterm-256color', COLORTERM='truecolor')
    profile = """(version 1)
    (allow default)
    (deny network*)
    (deny file-write*)
    (allow file-write* (subpath (param "TMP")) (literal "/dev/null"))
    (deny file-read* (subpath "/Users") (subpath (param "PERSONAL")))
    """
    sandbox = ['/usr/bin/sandbox-exec', '-D', 'TMP=' + tmp, '-D',
               'PERSONAL=' + str(Path.home().resolve()), '-p', profile]

    def run(*args):
        child = subprocess.Popen([*sandbox, str(node), *args], cwd=work, env=env,
                                 stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, start_new_session=True)
        try:
            output = child.communicate(timeout=35)[0]
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise SystemExit('timeout') from None
        if b'sandbox_apply' in output:
            raise SystemExit('sandbox unavailable')
        return child.returncode, output

    def launch(entry):
        master, slave = pty.openpty()
        data = bytearray()
        declined = False
        try:
            child = subprocess.Popen([*sandbox, str(node), str(entry)], cwd=work, env=env,
                                     stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.1)[0]:
                    data.extend(os.read(master, 8192))
                    if not declined and b'Enter safe mode? [Y/n]' in data:
                        os.write(master, b'n\r')
                        declined = True
                elif child.poll() is not None:
                    return child.returncode, data, declined
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise SystemExit('PTY timeout')
        finally:
            os.close(master)
            os.close(slave)

    profile_dir = home / '.dsh/profiles/dsh-tui'
    name = '@deepseek-harness-tui/dsh-tui'
    plugin = '@dsh-electron/dsh-plugin-multi-root-workspace'
    if deps:
        from offline import stage, interact
        stage(deps, tui, profile_dir, modules, name, require)
    for package, src in ([(plugin, pack)] if deps else [(name, tui), (plugin, pack)]):
        dest = profile_dir / 'node_modules' / package
        dest.mkdir(parents=True)
        require(subprocess.run(['/usr/bin/tar', '-xf', src, '-C', dest, '--strip-components=1'],
                               env=env, stderr=subprocess.DEVNULL).returncode == 0)
    entry = profile_dir / 'node_modules' / name / 'bin/dsh-tui.js'
    probe = Path(__file__).with_name('adapter.mjs').resolve()
    for phase in ['initial', 'reopen']:
        rc, raw = run(probe, phase, str(entry), str(cli), str(pack), str(tui))
        flags = ['loaded', 'prepared', 'selected', 'layers', 'disposed']
        reached = [x for x in flags if x.encode() in raw.splitlines()]
        print(json.dumps(dict(adapter=phase, rc=rc, reached=reached)), flush=True)
        require(rc == 0 and flags == reached)
        rc, dump = run(str(entry), '--dump-config')
        print(json.dumps(dict(dump=phase, rc=rc, cold=b'multi-root-client' in dump,
                              tui=name.encode() in dump, managedSettings=b'cordis:managed-worktree-settings' in dump)))
        require(rc == 0 and b'multi-root-client' in dump and name.encode() in dump)
        require(b'cordis:managed-worktree-settings' not in dump)
        if deps:
            interact(phase, [*sandbox, str(node), str(entry)], work, env)
            continue
        rc, out, declined = launch(entry)
        known = json.loads((entry.parent.parent / 'package.json').read_bytes())['dependencies']
        missing = [k for k in known if f"Cannot find package '{k}'".encode() in out]
        print(json.dumps(dict(entry=phase, rc=rc, missingModule=b'ERR_MODULE_NOT_FOUND' in out,
                              missing=missing, declinedSafeMode=declined, source='SOURCE_MAPPING_UNVERIFIED',
                              managed='NOT_RUN')), flush=True)
        # Pin the observed failure of this incomplete offline fixture. No successful
        # command or persistence can be inferred from either helper returning zero.
        require(rc == 1 and declined and b'ERR_MODULE_NOT_FOUND' in out and missing)
