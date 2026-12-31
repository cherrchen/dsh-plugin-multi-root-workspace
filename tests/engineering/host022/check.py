"""Darwin test only. Point the first argument at the local H8 CLI driver."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def run(lang):
    node = Path(shutil.which('node')).resolve()
    pnpm = Path(os.environ['npm_execpath']).resolve(strict=True)
    driver = Path(sys.argv[1]).resolve(strict=True).as_uri()
    with tempfile.TemporaryDirectory(prefix='mr22-', dir='/tmp') as tmp:
        base = Path(tmp).resolve()
        home = base / 'home'
        dsh = home / 'dsh'
        dsh.mkdir(mode=0o700, parents=True)
        env = dict(HOME=str(home), DSH_HOME=str(dsh), TMPDIR=str(base),
                   PATH=str(node.parent) + ':' + os.environ['PATH'], LANG=lang, LC_ALL=lang,
                   DSH_TELEMETRY_DISABLED='1', npm_config_offline='true', npm_execpath=str(pnpm),
                   COREPACK_ENABLE_NETWORK='0', npm_config_userconfig='/dev/null')
        proc = subprocess.run([node, '--import', 'tsx/esm', '--import', './tests/support/source-loader.mjs',
                               'tests/engineering/host022/run.mjs', driver, *sys.argv[2:]],
                              env=env, capture_output=True, text=True, timeout=240)
        if proc.returncode:
            raise RuntimeError((lang, proc.returncode))
        results = [json.loads(line[4:]) for line in proc.stdout.splitlines() if line.startswith('H22 ')]
        for result in results:
            print(json.dumps(result), flush=True)
        return results


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('assertions required')
    if sys.argv[2:] == ['blocked']:
        assert len(run('en_US.UTF-8')) == 2
        sys.exit(0)
    en, zh = [run(locale) for locale in ['en_US.UTF-8', 'zh_CN.UTF-8']]
    assert len(en) == len(zh) == 6
    for a, b in zip(en, zh):
        assert a.pop('locale') != b.pop('locale')
        assert a == b
        assert a['empty']['empty'] and a['empty']['kind'] == 'success'
        assert a['carrier']['text'].startswith('installation-status: managed-connected (native);')
        if a['variant'] == 'normal':
            assert a['populated']['populated']
            for key in ['unknown', 'echo', 'long', 'unicode', 'control', 'missingRef', 'badAccess']:
                row = a[key]
                assert row['fixed'] and row['safe'] and not row['homeEcho'], key
                if key != 'missingRef':
                    assert row['invalid'], key
            assert a['store'] == dict(rev=1, members=1, commits=1, receipts=1, consumed=1)
        else:
            assert not any(a['store'].values())
        if a['variant'] == 'legacy-file':
            assert a['reviewFailure']['text'].startswith('/workspace-folders: authority-unavailable')
        if a['variant'] == 'withdraw':
            assert a['withdrawn']['text'] == '/workspace-folders: authority-unavailable'
