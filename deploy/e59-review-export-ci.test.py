from pathlib import Path
import subprocess
import tempfile

root = Path.cwd()
with tempfile.TemporaryDirectory(prefix='e59-core-ci-') as scratch:
    target = Path(scratch) / 'split'
    exported = subprocess.run(
        ['bash', str(root / 'scripts/split-export.sh'), str(target)],
        cwd=root, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    assert exported.returncode == 0, exported.stdout
    core = target / 'core'
    assert not any((p / 'RUNBOOK.md').exists() for p in (core / 'skin').iterdir())
    result = subprocess.run(
        ['python3', 'deploy/e59-review-config-order.test.py'], cwd=core,
        text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    print(result.stdout, end='')
    assert result.returncode == 0, 'Core CI must run without a community skin'
