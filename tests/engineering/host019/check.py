"""POSIX offline test only. Run from a built checkout with the exact installed DSH version."""
import errno
import json
import os
import pty
import select
import shutil
import signal
import sys
import tempfile
import termios
import time
from pathlib import Path


def run(variant, version):
    node = shutil.which('node')
    if not node or not __debug__:
        raise RuntimeError('Node and Python assertions are required')
    with tempfile.TemporaryDirectory(prefix='mr19-', dir='/tmp') as home:
        home = Path(home).resolve()
        base = home / 'case'
        base.mkdir(mode=0o700)
        env = dict(HOME=str(home), DSH_HOME=str(base), TMPDIR=str(home), PATH=os.environ['PATH'],
                   DSH_TELEMETRY_DISABLED='1', LANG='en_US.UTF-8', TERM='xterm')
        pid, master = pty.fork()
        if not pid:
            assert os.tcgetpgrp(0) == os.getpgrp() == os.getpid()
            attrs = termios.tcgetattr(0)
            attrs[3] &= ~termios.ECHO
            termios.tcsetattr(0, termios.TCSANOW, attrs)
            entry = 'cold' if variant == 'cold' else 'run'
            os.execve(node, [node, '--import', 'tsx/esm', '--import', './tests/support/source-loader.mjs',
                             f'tests/engineering/host019/{entry}.mjs', variant], env)
        pending = []
        result = None
        buffer = b''
        end = time.monotonic() + 80
        exited = False
        try:
            while True:
                assert time.monotonic() < end, 'PTY deadline'
                if not select.select([master], [], [], 1)[0]:
                    continue
                try:
                    chunk = os.read(master, 4096)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not chunk:
                    break
                buffer += chunk
                assert len(buffer) < 65536
                while b'\n' in buffer:
                    line, buffer = buffer.split(b'\n', 1)
                    if not line.startswith(b'H19 '):
                        continue
                    event = json.loads(line[4:])
                    if 'pending' in event:
                        assert variant == 'cancel' and event['pending'] == ['native', 'enhanced'][len(pending)]
                        assert event['tty'] and os.getpgid(event['pid']) == pid
                        attrs = termios.tcgetattr(master)
                        assert attrs[3] & termios.ISIG and attrs[6][termios.VINTR] == b'\x03'
                        sent = os.write(master, b'\x03')
                        assert sent == 1
                        pending.append(event['pending'])
                    else:
                        assert result is None
                        result = event
            _, status = os.waitpid(pid, 0)
            exited = True
            code = os.waitstatus_to_exitcode(status)
            print(json.dumps(dict(variant=variant, pty=pending, exit=code, observation=result)), flush=True)
            assert code == 0 and result and result['variant'] == variant
            assert result['dsh'] == version
            if variant == 'cold':
                assert not result['baseline'] and result['overlay']
                return
            assert result['interrupts'] == len(pending) and not result['markers']
            assert pending == (['native', 'enhanced'] if variant == 'cancel' else [])
            assert [r['mode'] for r in result['runs']] == (pending or ['native'])
            for row in result['runs']:
                assert row['ready'] and row['clean'] and row['reviews'] == row['queries'] == 1
                assert row['requestMatched']
                if variant == 'cancel':
                    assert row['sameList'] and row['sameRegistryBytes'] and row['listeners'] == 0
                    assert row['probe'] == dict(version=result['dsh'], outcome='cancelled', interrupted=True,
                                                receipt='outcome-unknown', changed=False)
                    assert row['store']['phase'] == 'retired' and not row['store']['changed']
                    assert row['store']['rev'] == 0 and all(n == 0 for n in row['store']['counts'].values())
                else:
                    assert row['listed'] and row['receipt'] == 'committed'
                    assert row['store'] == dict(rev=1, receipts=1, commits=1, consumed=1, matched=1)
        finally:
            if not exited:
                try:
                    os.killpg(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)
            os.close(master)


if __name__ == '__main__':
    expected = sys.argv[1]
    assert expected in ['0.2.2-rc.5', '0.2.3-alpha.4']
    for case in ['cold', 'cancel', 'commit']:
        run(case, expected)
