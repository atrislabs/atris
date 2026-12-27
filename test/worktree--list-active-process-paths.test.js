'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listActiveProcessPaths, listLinuxProcessPaths } = require('../commands/worktree');

// Exercise the real command boundary without inspecting the host's processes.
function withCommands(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atris-process-paths-'));
  const previousPath = process.env.PATH;
  const canonicalRoot = fs.realpathSync(root);
  function command(name, stdout, status = 0) {
    fs.writeFileSync(path.join(root, name),
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exitCode = ${status};\n`,
      { mode: 0o700 });
  }
  process.env.PATH = root;
  try {
    run({ root: canonicalRoot, command });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('combines canonical current folders with absolute command argument paths', () => {
  withCommands(({ root, command }) => {
    const cwd = path.join(root, 'working');
    fs.mkdirSync(cwd);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(cwd, alias, 'dir');
    const script = path.join(root, 'script.js');
    const preload = path.join(root, 'preload.js');
    command('lsof', `p123\nn${alias}\r\nf cwd\n`);
    command('ps', `node ${script}\nnode --require=${preload}\nnode ${script}\n`);

    assert.deepStrictEqual(listActiveProcessPaths({ forceExecScan: true }), [cwd, script, preload]);
  });
});

test('resolves a repeated open path once per scan and follows a changed symlink next time', (t) => {
  withCommands(({ root, command }) => {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, alias, 'dir');
    command('lsof', `p123\nn${alias}\np456\nn${alias}\n`);
    command('ps', 'node relative.js\n');

    const resolve = t.mock.method(fs, 'realpathSync');
    const aliasCalls = () => resolve.mock.calls.filter(({ arguments: args }) => args[0] === alias).length;
    assert.deepStrictEqual(listActiveProcessPaths({ forceExecScan: true }), [first]);
    assert.strictEqual(aliasCalls(), 1);

    fs.unlinkSync(alias);
    fs.symlinkSync(second, alias, 'dir');
    assert.deepStrictEqual(listActiveProcessPaths({ forceExecScan: true }), [second]);
    assert.strictEqual(aliasCalls(), 2);
  });
});

test('keeps both the first token and remainder for an unquoted path with spaces', () => {
  withCommands(({ root, command }) => {
    command('lsof', `n${root}\n`);
    command('ps', `node ${root}/folder with spaces/script.js\n`);

    assert.deepStrictEqual(listActiveProcessPaths({ forceExecScan: true }), [
      root, `${root}/folder`, `${root}/folder with spaces/script.js`,
    ]);
  });
});

test('keeps folders when the open-file scan yields no usable paths', () => {
  withCommands(({ command }) => {
    command('lsof', 'p123\nf cwd\n');
    command('ps', 'node relative.js\n');
    assert.strictEqual(listActiveProcessPaths({ forceExecScan: true }), null);
  });
});

test('returns null when the current-folder scan fails or cannot launch', () => {
  withCommands(({ root, command }) => {
    command('ps', `node ${root}/script.js\n`);
    assert.strictEqual(listActiveProcessPaths({ forceExecScan: true }), null);
    command('lsof', `n${root}\n`, 1);
    assert.strictEqual(listActiveProcessPaths({ forceExecScan: true }), null);
  });
});

test('keeps folders when the argument scan fails or cannot launch', () => {
  withCommands(({ root, command }) => {
    command('lsof', `n${root}\n`);
    assert.strictEqual(listActiveProcessPaths({ forceExecScan: true }), null);
    command('ps', `node ${root}/discarded.js\n`, 1);
    assert.strictEqual(listActiveProcessPaths({ forceExecScan: true }), null);
  });
});

function writeProcProcess(procRoot, pid, { cwd, fds = [], maps = [], cmdline = [] }) {
  const dir = path.join(procRoot, pid);
  fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
  fs.symlinkSync(cwd, path.join(dir, 'cwd'));
  fds.forEach((target, index) => fs.symlinkSync(target, path.join(dir, 'fd', String(index + 3))));
  fs.writeFileSync(path.join(dir, 'maps'), maps.map((target) => `7f0000000000-7f0000001000 r-xp 00000000 08:01 12345 ${target}\n`).join(''));
  fs.writeFileSync(path.join(dir, 'cmdline'), `${cmdline.join('\0')}\0`);
}

test('linux scans read current folders, open and mapped files, and command lines from proc', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-proc-scan-')));
  try {
    const proc = path.join(root, 'proc');
    fs.mkdirSync(proc);
    const cwd = path.join(root, 'working');
    const alias = path.join(root, 'alias');
    const openFile = path.join(root, 'open.log');
    const socketFile = path.join(root, 'service.sock');
    const library = path.join(root, 'libworker.so');
    const spacedLibrary = path.join(root, 'folder with spaces', 'libworker.so');
    const script = path.join(root, 'script.js');
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.dirname(spacedLibrary), { recursive: true });
    fs.writeFileSync(openFile, 'open\n');
    fs.writeFileSync(socketFile, 'socket\n');
    fs.writeFileSync(library, 'lib\n');
    fs.writeFileSync(spacedLibrary, 'lib\n');
    fs.symlinkSync(cwd, alias, 'dir');
    fs.mkdirSync(path.join(proc, 'net'));
    fs.writeFileSync(path.join(proc, 'net', 'unix'), `Num RefCount Protocol Flags Type St Inode Path\n0000000000000000: 00000003 00000000 00000000 0001 03 12345 ${socketFile}\n`);
    writeProcProcess(proc, '123', {
      cwd: alias,
      fds: [openFile, 'socket:[12345]', 'socket:[99999]'],
      maps: [library, spacedLibrary.replace(/ /g, '\\040')],
      cmdline: ['node', script],
    });
    const otherCwd = path.join(root, 'other');
    const otherScript = path.join(root, 'other.js');
    fs.mkdirSync(otherCwd);
    writeProcProcess(proc, '456', { cwd: otherCwd, cmdline: ['node', otherScript] });
    const helperCwd = path.join(root, 'helper-only');
    fs.mkdirSync(helperCwd);
    writeProcProcess(proc, '789', { cwd: helperCwd, cmdline: ['/usr/bin/git', 'cat-file', '--batch-check'] });
    writeProcProcess(proc, '790', { cwd: helperCwd, cmdline: ['git', 'check-ignore', '--no-index', '--stdin', '-z'] });

    assert.deepStrictEqual(listLinuxProcessPaths(proc, { skip: new Set(['456']) }), {
      files: [cwd, openFile, socketFile, library, spacedLibrary],
      args: [script],
    });
    if (process.platform === 'linux') {
      assert.deepStrictEqual(listActiveProcessPaths({ procRoot: proc }), [cwd, openFile, socketFile, library, spacedLibrary, otherCwd, script, otherScript]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('linux scans fail closed when proc has no usable process evidence', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atris-proc-scan-empty-')));
  try {
    assert.strictEqual(listLinuxProcessPaths(root), null);
    const proc = path.join(root, 'proc');
    fs.mkdirSync(proc);
    assert.strictEqual(listLinuxProcessPaths(proc), null, 'a missing unix socket table cannot prove a copy unused');
    fs.mkdirSync(path.join(proc, 'net'));
    fs.writeFileSync(path.join(proc, 'net', 'unix'), 'Num RefCount Protocol Flags Type St Inode Path\n');
    assert.strictEqual(listLinuxProcessPaths(proc), null);
    writeProcProcess(proc, '123', { cwd: root, cmdline: [] });
    assert.strictEqual(listLinuxProcessPaths(proc), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
