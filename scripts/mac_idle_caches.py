#!/usr/bin/python3
"""Opt-in Mac cache maintenance. Preview by default, --apply for a bounded pass.

Run hourly, or invoke more frequently with --apply (successes are throttled).
Git's worktree cleaner owns entire checkouts. This script only owns named
build products. It never prunes dependency stores, archives or general temp.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import zipfile
from dataclasses import dataclass

HOUR = 3600
GIB = 1024 ** 3
LIMIT = 10 * GIB
MAX_ITEMS = 20
MAX_SECONDS = 150
HOME = Path.home()
STATE = HOME / '.atris/disk-reclaim.json'
LOG = HOME / 'Library/Logs/Atris/disk-reclaim.log'


@dataclass(frozen=True)
class Target:
    path: Path
    kind: str
    owner: Path
    repo: bool = False


def run(*args, timeout=15):
    return subprocess.run(args, check=True, capture_output=True, timeout=timeout).stdout


def processes():
    # Do not trust an incomplete scan. Normalize Darwin /var and /tmp aliases.
    lines = run('/usr/sbin/lsof', '-nP', '-Fn').splitlines()
    opened = {os.fsdecode(s[1:]) for s in lines if s.startswith(b'n/')}
    commands = run('/bin/ps', '-axo', 'comm=').decode(errors='replace').splitlines()
    if not opened or not commands:
        raise ValueError('no process inventory')
    return {('/private' + p if p.startswith(('/tmp/', '/var/')) else p)
            for p in opened}, {Path(c.strip()).name for c in commands}


def busy(item, inventory):
    opened, programs = inventory
    root = str(item.owner)
    if any(p == root or p.startswith(root + '/') for p in opened):
        return True
    if item.kind == 'chrome':
        return any(p.startswith('Google Chrome') for p in programs)
    if item.kind == 'turbo':
        return any(p.startswith('next-server') for p in programs)
    if item.kind == 'desktop':
        return bool(programs & {'electron-builder', 'codesign', 'productbuild', 'hdiutil'})
    return any(p.startswith(('swift', 'clang')) or p in ('Xcode', 'xcodebuild', 'Simulator')
               for p in programs)


def discover(workspace, derived, temp, shared=Path('/private/tmp')):
    # No recursive home scan. Only immediate Arena projects and registered
    # agent locations. The registration and ignore rules are checked later.
    copies = workspace / '.agent-worktrees'
    projects = [p for p in workspace.glob('*') if not p.name.startswith('.')]
    projects.extend(copies.glob('*/*'))
    for repo in projects:
        if not (repo / '.git').exists() or repo.resolve() != repo:
            continue
        if (repo / 'package.json').is_file():
            for rel in ('.next/cache/turbopack', '.next/dev/cache/turbopack'):
                yield Target(repo / rel, 'turbo', repo, True)
        if (repo / 'Package.swift').is_file():
            for cache in repo.glob('.build/*-apple-macosx/debug/ModuleCache'):
                yield Target(cache, 'modules', repo, True)
        if (repo.parent == copies / 'project-obelisk' and
                re.fullmatch(r'[a-z0-9-]+-release-[a-z0-9-]+', repo.name)):
            yield Target(repo / 'release/mac-arm64', 'desktop', repo, True)
        for path in repo.glob('build/*derived-data/ModuleCache.noindex'):
            yield Target(path, 'modules', repo, True)
    yield Target(derived / 'ModuleCache.noindex', 'modules', derived)
    for d in derived.glob('*-*'):
        if (d / 'info.plist').is_file():
            yield Target(d / 'ModuleCache.noindex', 'modules', d)
            for path in d.glob('Build/Intermediates.noindex/*/Objects-normal/*'):
                yield Target(path, 'objects', d)
    for root in {temp, shared}:
        for d in root.glob('*'):
            if not re.fullmatch(r'(?:p99|project99|hud|wrapped|rings-check|atris)-[\w.-]+', d.name):
                continue
            if d.is_symlink() or not d.is_dir() or (d / '.git').exists():
                continue
            if 'clang' in d.name or d.name.endswith('-modules'):
                yield Target(d, 'modules', d)
            for rel in ('cache', 'ios-cache', 'modules'):
                yield Target(d / rel, 'modules', d)
            for build in (d, d / 'build'):
                if (build / 'debug.yaml').is_file() and (build / 'workspace-state.json').is_file():
                    yield Target(build / 'arm64-apple-macosx/debug/ModuleCache', 'modules', d)
    chrome = temp.parent / 'X/com.google.Chrome.code_sign_clone'
    for d in chrome.glob('code_sign_clone.*'):
        if re.fullmatch(r'code_sign_clone\.[A-Za-z0-9]{6}', d.name):
            yield Target(d, 'chrome', d)


def repository_ok(item):
    root = item.owner
    rel = str(item.path.relative_to(root))
    def git(*args):
        return run('/usr/bin/git', '--no-optional-locks', '-C', root, *args)
    if Path(os.fsdecode(git('rev-parse', '--show-toplevel').strip())) != root:
        return False
    rows = git('worktree', 'list', '--porcelain', '-z').split(b'\0\0')
    row = next((r for r in rows if r.startswith(b'worktree ' + os.fsencode(root) + b'\0')), None)
    if not row or b'\0locked' in row or b'\0prunable' in row:
        return False
    if item.kind == 'desktop' and row == rows[0]:
        return False
    return bool(git('check-ignore', '--', rel + '/')) and not git('ls-files', '--', rel)


def archived(path):
    # Read only. Never extract a zip or trust a checksum from a build log.
    archives = list(path.parent.glob('Atris-*-arm64-mac.zip'))
    if len(archives) != 1 or archives[0].resolve() != archives[0]:
        return False
    if set(path.iterdir()) != {path / 'Atris.app'}:
        return False
    with zipfile.ZipFile(archives[0]) as archive:
        if 'Atris.app/Contents/MacOS/Atris' not in archive.namelist():
            return False
        for f in path.rglob('*'):
            key = f.relative_to(path).as_posix()
            if f.is_symlink():
                info = archive.getinfo(key)
                if info.file_size > 4096 or archive.read(info) != os.fsencode(os.readlink(f)):
                    return False
            elif f.is_dir():
                continue
            else:
                if archive.getinfo(key).file_size != f.stat().st_size:
                    return False
                with f.open('rb') as src, archive.open(key) as saved:
                    for block in iter(lambda: src.read(1048576), b''):
                        if block != saved.read(len(block)):
                            return False
                    if saved.read(1):
                        return False
    return True


def on_error(error):
    raise error


def snapshot(item, cutoff, metadata_only=False):
    p = item.path
    if not p.is_dir() or p.resolve() != p or not p.is_relative_to(item.owner) or p.is_mount():
        return None
    if item.repo and not repository_ok(item):
        return None
    if item.kind == 'chrome':
        bundle = p / 'Google Chrome.app.bundle'
        if set(p.iterdir()) != {bundle} or bundle.is_symlink() or not bundle.is_dir():
            return None
    digest = hashlib.sha256()
    count = 0
    size = 0
    marker = False
    dev = p.stat().st_dev
    for folder, dirs, files in os.walk(p, onerror=on_error):
        dirs.sort()
        for f in [Path(folder)] + [Path(folder)/n for n in sorted(files)] + [
                Path(folder)/n for n in dirs if (Path(folder)/n).is_symlink()]:
            st = f.lstat()
            count += 1
            if (st.st_dev != dev or st.st_uid != os.getuid() or st.st_mtime > cutoff
                    or count > 75000 or f.name in ('.git', '.env') or f.name.startswith('.env.')):
                return None
            digest.update(os.fsencode(str(f)) + repr((st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)).encode())
            size += st.st_blocks * 512
            if size > LIMIT:
                return None
            if stat.S_ISDIR(st.st_mode):
                continue
            if stat.S_ISLNK(st.st_mode):
                if item.kind not in ('chrome', 'desktop') or not f.resolve().is_relative_to(p):
                    return None
                continue
            # Chrome hard-links its launcher to the installed executable.
            # Only accept that specific link, never traverse it during removal.
            launcher = (item.kind == 'chrome' and f == bundle / 'Contents/MacOS/Google Chrome'
                        and f.samefile('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
            if not stat.S_ISREG(st.st_mode) or (st.st_nlink != 1 and not launcher):
                return None
            if item.kind == 'modules':
                if f.suffix not in ('.pcm', '.swiftmodule', '.timestamp', '.modulevalidation'):
                    return None
                marker |= f.suffix in ('.pcm', '.swiftmodule')
            elif item.kind == 'turbo':
                if f.name not in ('CURRENT', 'LOG') and not re.fullmatch(r'[0-9a-fA-F]+\.(sst|meta|del)', f.name):
                    return None
                marker |= f.suffix == '.sst'
            elif item.kind == 'objects':
                if f.suffix not in ('.o', '.d', '.dia', '.swiftdeps', '.swiftconstvalues', '.stringsdata',
                                    '.swiftdoc', '.swiftmodule', '.swiftsourceinfo', '.pcm', '.scan'):
                    return None
                marker |= f.suffix == '.o'
            elif item.kind in ('desktop', 'chrome'):
                marker = True
            else:
                return None
    if not marker or size < 8 * 1024 * 1024:
        return None
    if item.kind == 'desktop':
        archives = list(p.parent.glob('Atris-*-arm64-mac.zip'))
        if len(archives) != 1 or not archives[0].is_file() or archives[0].is_symlink():
            return None
        saved = archives[0].stat()
        digest.update(repr((saved.st_ino, saved.st_ctime_ns, saved.st_size)).encode())
        if not metadata_only and not archived(p):
            return None
    if item.kind == 'chrome' and not metadata_only:
        run('/usr/bin/codesign', '--verify', '--strict',
            '-R=identifier "com.google.Chrome" and anchor apple generic', bundle)
    return size, digest.hexdigest()


def sweep(targets, apply=False, pressure=False, inventory=processes, now=None, emit=print):
    started = time.monotonic()
    now = time.time() if now is None else now
    first = inventory()
    count = total = 0
    minimum_hours = 2 if pressure else 24
    candidates = []
    for item in targets:
        try:
            hours = max(minimum_hours, {'chrome': 6, 'desktop': 6}.get(item.kind, 0))
            cutoff = now - hours * HOUR
            if item.path.is_dir() and item.path.lstat().st_mtime <= cutoff and not busy(item, first):
                candidates.append((item.path.lstat().st_mtime, item, cutoff))
        except OSError:
            continue
    # APFS clones may share blocks. Prioritize unique compiler output.
    for _, item, cutoff in sorted(candidates, key=lambda x: (x[1].kind == 'chrome', x[0])):
        if count >= MAX_ITEMS or time.monotonic() - started > MAX_SECONDS:
            break
        if item.kind == 'chrome' and total > LIMIT - 2 * GIB:
            break
        try:
            proof = snapshot(item, cutoff)
            if not proof or total + proof[0] > LIMIT:
                continue
            emit(f'candidate {proof[0]} bytes {item.path}')
            if apply:
                if (not shutil.rmtree.avoids_symlink_attacks or busy(item, inventory())
                        or item.path.resolve() != item.path
                        or snapshot(item, cutoff) != proof):
                    continue
                # Check activity again after expensive archive verification.
                # A final metadata pass catches changes during lsof.
                if busy(item, inventory()) or snapshot(item, cutoff, metadata_only=True) != proof:
                    continue
                if time.monotonic() - started > MAX_SECONDS:
                    break
                shutil.rmtree(item.path)
                emit(f'cleared {item.path}')
            total += proof[0]
            count += 1
        except (OSError, ValueError, RuntimeError, KeyError, subprocess.SubprocessError, zipfile.BadZipFile) as err:
            emit(f'kept {item.path} ({type(err).__name__})')
    return count, total


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--now', action='store_true', help='ignore the hour since the previous pass')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    apply = args.apply and not args.dry_run
    if sys.platform != 'darwin':
        parser.error('requires macOS')
    def log(message):
        print(message, flush=True)
        if apply:
            with LOG.open('a') as out:
                print(time.strftime('%Y-%m-%d %H:%M:%S'), message, file=out)
    if not apply:
        return perform(args, apply, log)
    STATE.parent.mkdir(parents=True, exist_ok=True)
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with open(str(STATE) + '.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        return perform(args, apply, log)


def perform(args, apply, log):
    if apply:
        try:
            last = json.loads(STATE.read_text())['last']
        except (OSError, ValueError, KeyError, TypeError):
            last = 0
        if isinstance(last, (int, float)) and not args.now and 0 <= time.time() - last < HOUR:
            return
    started = int(time.time())
    before = shutil.disk_usage(HOME).free
    temp = Path(os.fsdecode(run('/usr/bin/getconf', 'DARWIN_USER_TEMP_DIR').strip())).resolve()
    targets = discover(HOME / 'arena', HOME / 'Library/Developer/Xcode/DerivedData', temp)
    count, total = sweep(targets, apply, before < 25 * GIB, emit=log)
    after = shutil.disk_usage(HOME).free
    report = dict(last=started, count=count, bytes=total, before=before, after=after,
                  free_gb=round(after / 1e9, 1), mode='apply' if apply else 'preview')
    log(json.dumps(report))
    if apply:
        with tempfile.NamedTemporaryFile('w', dir=STATE.parent, delete=False) as f:
            json.dump(report, f)
        os.replace(f.name, STATE)


if __name__ == '__main__':
    main()
