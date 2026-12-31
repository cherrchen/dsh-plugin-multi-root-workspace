"""Offline ordinary-profile diagnostic. Never accepts or creates managed approval."""
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import subprocess
import tarfile
import termios
import time


def stage(deps, tui, profile, modules, name, require):
    lock = (deps / 'package-lock.json').read_bytes()
    checksum = hashlib.sha256(lock).hexdigest()
    require(checksum == '0d5e25228ed752d215f2c068cc0f34515f131d4332616e82ff94f350b4d1c63b')
    packages = json.loads(lock)['packages']
    rel = 'node_modules/' + name
    declared = packages[rel]
    installed = 0
    for key, row in packages.items():
        if not key or (row.get('optional') and not (deps / key).exists()):
            continue
        require(json.loads((deps / key / 'package.json').read_bytes())['version'] == row['version'])
        installed += 1
    bundled = {rel + '/node_modules/' + k for k in declared['bundleDependencies']}
    require(len(bundled) == 8 and bundled == {k for k, row in packages.items() if row.get('inBundle')})
    source = deps / 'node_modules'
    require(not (source / '@deepseek-ai').exists())
    for link in source.rglob('*'):
        if link.is_symlink():
            require(link.resolve(strict=True).is_relative_to(source))
    shutil.copytree(source, profile / 'node_modules', symlinks=True)
    with tarfile.open(tui) as tar:
        files = [m for m in tar if m.isfile()]
        for m in files:
            require((profile / rel / m.name.removeprefix('package/')).read_bytes() == tar.extractfile(m).read())
    peers = [k for k in declared['peerDependencies'] if k.startswith('@deepseek-ai/dsh')]
    for pkg in peers:
        require(json.loads((modules / pkg / 'package.json').read_bytes())['version'] == '0.2.2-rc.5')
    ignore = Path(__file__).resolve().parents[3] / 'node_modules/ignore'
    require(json.loads((ignore / 'package.json').read_bytes())['version'] == '7.0.17')
    require(packages['node_modules/zod']['version'] == '4.6.7')
    shutil.copytree(ignore, profile / 'node_modules/ignore')
    print(json.dumps(dict(lock=checksum, installed=installed, bundled=len(bundled), files=len(files),
                          backend='0.2.2-rc.5', dshPeers=len(peers))), flush=True)


def interact(phase, argv, work, env):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (36, 140))
    data = bytearray()
    events = []
    snapshots = []
    child = subprocess.Popen(argv, cwd=work, env=env, stdin=slave, stdout=slave,
                             stderr=slave, start_new_session=True)

    def read(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if select.select([master], [], [], 0.1)[0]:
                data.extend(os.read(master, 8192))
            elif child.poll() is not None:
                break

    def observe(label, start):
        text = re.sub(rb'\x1b\[[0-?]*[ -/]*[@-~]', b'', data[start:]).decode(errors='replace').lower()
        terms = ['initialization-required', 'installation-status:', 'workspace-folders-status',
                 'workspace-folders list', 'unknown command', 'not found', 'unknown slash',
                 'no additional', 'additional roots', 'registered access', 'not available',
                 'welcome to dsh-tui', 'accounts and models', 'step 1', 'sign in', 'api key',
                 'err_module_not_found', 'cannot find', 'failed', 'missing', 'eperm',
                 'enter safe mode', 'starting', '❯', 'permission mode', 'trust', 'login']
        hits = [term for term in terms if term in text]
        events.append(dict(step=label, bytes=len(data)-start, signals=hits))
        return hits

    try:
        for _ in range(40):
            read(0.5)
            if child.poll() is not None or b'Enter safe mode?' in data or '❯'.encode() in data:
                break
        read(1)
        hits = observe('start', 0)
        if 'enter safe mode' in hits:
            os.write(master, b'n\r')
        elif child.poll() is None:
            if 'welcome to dsh-tui' in hits or 'step 1' in hits:
                os.write(master, b'\x1b')
                read(1)
            for label, command in [('status', b'/workspace-folders-status'), ('list', b'/workspace-folders list'), ('exit', b'/exit')]:
                if child.poll() is not None:
                    break
                before = len(data)
                os.write(master, command)
                read(0.4)
                start = len(data)
                os.write(master, b'\r')
                read(2)
                observe(label, start)
                if label != 'exit':
                    snapshots.append([before, start, len(data)])
        read(3)
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
        os.close(master)
        os.close(slave)
    helper = Path(__file__).with_name('inspect.mjs').resolve()
    result = subprocess.run([*argv[:-1], helper, json.dumps(snapshots)], input=data, cwd=work,
                            env=env, capture_output=True, timeout=15)
    if result.returncode:
        raise SystemExit('screen analysis failed')
    print(json.dumps(dict(entry=phase, screen=json.loads(result.stdout), rc=child.returncode, events=events, bytes=len(data),
                          sha256=hashlib.sha256(data).hexdigest(), managed='NOT_RUN',
                          source='SOURCE_MAPPING_UNVERIFIED')), flush=True)
