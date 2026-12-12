import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { test } from 'node:test';
import {
  captureServerOutput,
  reportersHoldServerOutput,
  serverOutputHoldMark,
  serverOutputTail,
} from '../dist/runner/capture-server.js';
import { CLI_SPAWN_TIMEOUT_MS, mkNonGitTmp, mkTmp, rmTmp } from './helpers.mjs';

// Issue #1615: Playwright drops a webServer command's standard output unless the config pipes
// it, so a Storybook or app build that fails to start showed only "Broken build, fix the error
// above." with nothing above it. The capture keeps that output in a file and shows its last lines
// when the server fails; none of it reaches the log of a run whose server starts, under any
// reporter, as on main.

const root = fileURLToPath(new URL('../', import.meta.url));
const SERVER_LINE = /SERVER-STDOUT/;

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A project `@playwright/test` that reports `version` and forwards to the installed one, so the
 * capture's version check sees an older Playwright while the run itself is the installed one.
 */
function reportedPlaywright(dir, version) {
  const real = fs.realpathSync(path.join(root, 'node_modules/@playwright/test'));
  const pkg = path.join(dir, 'node_modules/@playwright/test');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({
      name: '@playwright/test',
      version,
      exports: { '.': './index.js', './cli': './cli.js', './package.json': './package.json' },
    }),
  );
  fs.writeFileSync(
    path.join(pkg, 'index.js'),
    `module.exports = require(${JSON.stringify(path.join(real, 'index.js'))});\n`,
  );
  fs.writeFileSync(path.join(pkg, 'cli.js'), `require(${JSON.stringify(path.join(real, 'cli.js'))});\n`);
}

/**
 * A project whose server command prints 70 build lines on stdout, then serves (logging each
 * request on stdout) or fails with `failure`. Five capture tests each request a page.
 */
async function project(
  t,
  { failure, stdout, reporter, quiet = false, timeout, graceful = false, playwrightVersion, env = {} },
) {
  const dir = mkNonGitTmp('styleproof-server-output-');
  t.after(() => rmTmp(dir));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.mkdirSync(path.join(dir, 'node_modules/@playwright'), { recursive: true });
  if (playwrightVersion) reportedPlaywright(dir, playwrightVersion);
  else
    fs.symlinkSync(
      path.join(root, 'node_modules/@playwright/test'),
      path.join(dir, 'node_modules/@playwright/test'),
      'dir',
    );
  fs.mkdirSync(path.join(dir, 'e2e'));
  fs.writeFileSync(
    path.join(dir, 'e2e/styleproof.spec.ts'),
    `import { test } from '@playwright/test';
for (let page = 1; page <= 5; page += 1)
  test('styleproof capture ' + page, async () => { await fetch('http://127.0.0.1:${port}/page' + page); });
`,
  );
  const failures = {
    start:
      "console.log('Error: cannot resolve ./tokens.css from src/Button.css'); console.error('Broken build, fix the error above.'); process.exit(1);",
    silent: "console.error('Broken build, fix the error above.'); process.exit(1);",
    hang: 'setInterval(() => {}, 1000);',
    huge: "console.log('y'.repeat(300000)); process.exit(1);",
    long: "console.log('x'.repeat(65000)); console.log('\\u001b[31mred\\u001b[0m bell\\u0007 nul\\u0000 cr\\r done'); process.exit(1);",
  };
  fs.writeFileSync(
    path.join(dir, 'server.mjs'),
    `import http from 'node:http';
for (let line = 1; line <= 70; line += 1) console.log('build step ' + line);
${
  failure
    ? failures[failure]
    : `http.createServer((req, res) => { console.log('SERVER-STDOUT ' + req.method + ' ' + req.url); res.end('ok'); }).listen(${port}, '127.0.0.1');`
}
`,
  );
  const server = `{ command: ${JSON.stringify(`"${process.execPath}" server.mjs`)}, url: 'http://127.0.0.1:${port}/ready'${stdout ? `, stdout: '${stdout}'` : ''}${timeout ? `, timeout: ${timeout}` : ''}${graceful ? ", gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 }" : ''} }`;
  const reporterOption = reporter ? `reporter: ${JSON.stringify(reporter)}, ` : '';
  fs.writeFileSync(
    path.join(dir, 'playwright.styleproof.config.ts'),
    `export default { testDir: './e2e', ${reporterOption}${quiet ? 'quiet: true, ' : ''}webServer: ${server} };`,
  );
  const result = spawnSync(process.execPath, [path.join(root, 'bin/styleproof-map.mjs')], {
    cwd: dir,
    env: { ...process.env, CI: '', BASE_URL: '', STYLEPROOF_WORKERS: '1', DEBUG: '', ...env },
    encoding: 'utf8',
    timeout: CLI_SPAWN_TIMEOUT_MS,
  });
  return {
    status: result.status,
    raw: `${result.stdout}${result.stderr}`,
    output: stripVTControlCharacters(`${result.stdout}${result.stderr}`),
  };
}

test('a server command that fails to start shows its own last output lines and a pointer to them', async (t) => {
  const { status, output } = await project(t, { failure: 'start' });
  assert.notEqual(status, 0, output);
  assert.match(output, /Process from config\.webServer was not able to start/);
  assert.match(
    output,
    /\[WebServer\] Error: cannot resolve \.\/tokens\.css from src\/Button\.css/,
    'the build error itself',
  );
  assert.match(output, /styleproof-map: the server command's output \(last 50 of 71 lines\):/);
  assert.doesNotMatch(output, /\[WebServer\] build step 21\n/, 'only the last lines');
  assert.match(output, /\[WebServer\] build step 22\n/);
  assert.match(output, /styleproof-map: the server command did not start; its own error is in its output above\./);
  const pointer = output.indexOf('styleproof-map: the server command did not start');
  assert.ok(output.indexOf('tokens.css') < pointer, 'the pointer follows the lines it points at');
});

// The reporter Playwright picks with CI set is `dot`, which writes no newline between results.
for (const [name, reporter, ci] of [
  ['CI set, default (dot) reporter', undefined, '1'],
  ['CI unset, default (list) reporter', undefined, ''],
  ['dot reporter', 'dot', '1'],
  ['list reporter', 'list', '1'],
  ['line reporter', 'line', '1'],
  ['github reporter', 'github', '1'],
]) {
  test(`${name}: a server that starts and logs every request leaves its output out of the log, as on main`, async (t) => {
    const { status, output } = await project(t, { reporter, env: { CI: ci } });
    assert.equal(status, 0, output);
    assert.match(output, /5 passed/, 'the capture tests ran and requested pages');
    assert.doesNotMatch(output, SERVER_LINE, 'no request line the server printed during the run');
    assert.doesNotMatch(output, /build step/, 'no build line the server printed before it started');
    assert.doesNotMatch(output, /the server command/);
  });
}

test('DEBUG=pw:webserver prints the server output as Playwright does on main', async (t) => {
  const { status, output } = await project(t, { env: { CI: '1', DEBUG: 'pw:webserver' } });
  assert.equal(status, 0, output);
  assert.match(output, /\[WebServer\] build step 70/);
  assert.match(output, SERVER_LINE);
});

test("a config that pipes the server's stdout itself still prints it as it runs", async (t) => {
  const { status, output } = await project(t, { stdout: 'pipe', env: { CI: '1' } });
  assert.equal(status, 0, output);
  assert.match(output, /\[WebServer\] build step 70/);
});

test('a quiet reporter config still gets a true message for a server that printed', async (t) => {
  const { status, output } = await project(t, { failure: 'start', quiet: true, env: { CI: '1' } });
  assert.notEqual(status, 0, output);
  assert.doesNotMatch(output, /printed nothing/, 'the server did print');
  assert.match(output, /Process from config\.webServer was not able to start/, 'quiet keeps the error');
  assert.match(output, /\[WebServer\] Error: cannot resolve \.\/tokens\.css/);
});

test('a server whose error is on stderr: Playwright shows that, and the stdout tail sits beside it', async (t) => {
  const { status, output } = await project(t, { failure: 'silent' });
  assert.notEqual(status, 0, output);
  assert.match(output, /\[WebServer\] Broken build, fix the error above\./, 'Playwright shows stderr itself');
  assert.match(output, /the server command's output \(last 50 of 70 lines\)/);
});

test('a server that never becomes ready is said to time out, not to fail to start', async (t) => {
  const { status, output } = await project(t, { failure: 'hang', timeout: 2000 });
  assert.notEqual(status, 0, output);
  assert.match(output, /Timed out waiting 2000ms from config\.webServer/);
  assert.match(
    output,
    /styleproof-map: the server command was not ready before its timeout; its own error is in its output above\./,
  );
  assert.doesNotMatch(output, /did not start/);
});

test('a shown server line is capped and carries no control bytes', async (t) => {
  const { status, raw, output } = await project(t, { failure: 'long' });
  assert.notEqual(status, 0, output);
  const shown = raw.split('\n').filter((line) => line.startsWith('[WebServer] '));
  const long = shown.find((line) => line.includes('xxxx'));
  assert.ok(long, raw);
  assert.match(long, /… \(64500 more characters\)$/);
  assert.ok(long.length < 600, `cut to a readable length: ${long.length}`);
  const colored = shown.find((line) => line.includes('bell'));
  assert.equal(colored, '[WebServer] red bell nul cr done');
  const controlByte = (line) =>
    [...line].some((character) => {
      const code = character.codePointAt(0);
      return (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    });
  for (const line of shown) assert.equal(controlByte(line), false, JSON.stringify(line));
});

test('a last line longer than the read window is still shown, cut, instead of no line at all', async (t) => {
  const { status, raw, output } = await project(t, { failure: 'huge' });
  assert.notEqual(status, 0, output);
  assert.match(output, /styleproof-map: the server command's output \(last 1 of 71 lines\):/);
  const shown = raw.split('\n').filter((line) => line.startsWith('[WebServer] '));
  const huge = shown.find((line) => line.includes('yyyy'));
  assert.ok(huge, raw);
  assert.match(huge, /^\[WebServer\] …y+… \(\d+ more characters\)$/);
});

test('captureServerOutput: redirects an unset stdout; leaves every config choice alone', () => {
  const file = "/tmp/it's out.log";
  const posix = { platform: 'linux', debug: '' };
  assert.deepEqual(captureServerOutput({ command: 'serve # note' }, file, posix), {
    command: "(\nserve # note\n) >> '/tmp/it'\\''s out.log'",
  });
  const two = captureServerOutput([{ command: 'a', name: 'api' }, { command: 'b' }], file, posix);
  assert.deepEqual(
    two.map((server) => server.command),
    ["(\na\n) >> '/tmp/it'\\''s out.log'", "(\nb\n) >> '/tmp/it'\\''s out.log'"],
  );
  for (const [why, webServer, options] of [
    ['stdout set', [{ command: 'a', stdout: 'ignore' }, { command: 'b' }], posix],
    ['waits on stdout', { command: 'a', wait: { stdout: /ready/ } }, posix],
    ['no command', { url: 'http://127.0.0.1:3000' }, posix],
    ['Windows', { command: 'a' }, { platform: 'win32', debug: '' }],
    ['DEBUG=pw:webserver', { command: 'a' }, { platform: 'linux', debug: 'pw:webserver' }],
    ['DEBUG=pw:*', { command: 'a' }, { platform: 'linux', debug: 'pw:*' }],
    [
      'gracefulShutdown in the config',
      [{ command: 'a 2>&1', gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 } }, { command: 'b' }],
      posix,
    ],
  ]) {
    assert.equal(captureServerOutput(webServer, file, options), webServer, why);
  }
  // StyleProof's coverage adds gracefulShutdown to a single program; the config did not set it.
  const instrumented = { command: 'node server.mjs', gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 } };
  assert.equal(
    captureServerOutput(instrumented, file, { ...posix, configured: { command: 'node server.mjs' } }).command,
    "(\nnode server.mjs\n) >> '/tmp/it'\\''s out.log'",
  );
  assert.notEqual(
    captureServerOutput({ command: 'a' }, file, { platform: 'linux', debug: 'pw:*,-pw:webserver' }).command,
    'a',
    'a skipped channel prints nothing on main either',
  );
});

test('serverOutputTail: reports only a failed or late start, from the file', () => {
  const dir = mkTmp('styleproof-server-tail-');
  try {
    const file = path.join(dir, 'server.log');
    fs.writeFileSync(file, 'vite build\n');
    const tail = serverOutputTail(file);
    tail.see('·[WebServer] a line some test printed\n');
    assert.deepEqual(tail.failureLines('styleproof-map'), [], 'no failed start, nothing to show');
    tail.see('Error: Process from config.webServer was not able to start. Exit code: 1\n');
    assert.deepEqual(tail.failureLines('styleproof-map'), [
      "styleproof-map: the server command's output (1 line):\n",
      '[WebServer] vite build\n',
      'styleproof-map: the server command did not start; its own error is in its output above.\n',
    ]);
    const empty = path.join(dir, 'empty.log');
    fs.writeFileSync(empty, '');
    const silent = serverOutputTail(empty);
    silent.see('Error: Process from config.webServer exited early.\n');
    assert.deepEqual(silent.failureLines('styleproof-map'), [
      'styleproof-map: the server command did not start and printed nothing on its standard output\n',
    ]);
    const untouched = serverOutputTail(path.join(dir, 'never-written.log'));
    untouched.see('Error: Process from config.webServer exited early.\n');
    assert.deepEqual(untouched.failureLines('styleproof-map'), [], 'output left to Playwright: nothing to add');
  } finally {
    rmTmp(dir);
  }
});

// #1620 reviews: the wrap must never change how a server stops. With `gracefulShutdown` Playwright
// signals the command's process group and waits for its pipes to close. A wrapped command that
// sends its stderr elsewhere, or has more than one part, then stopped differently from main
// (early, or not at all), whatever the wrapping shell did with the signal. So a server whose
// config sets `gracefulShutdown` is not wrapped. The one wrapped command that is still stopped by
// a signal is a single program StyleProof's own coverage gives a `gracefulShutdown`; it holds
// Playwright's pipes itself, so it is waited for under every shell.
const SHELLS = ['/bin/sh', 'bash', 'dash'].filter(
  (shell) => spawnSync(shell, ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0,
);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A server that writes its pid, serves, and exits `exitAfter` ms after SIGTERM. */
function slowServer(dir, port, exitAfter) {
  fs.writeFileSync(
    path.join(dir, 'server.mjs'),
    `import http from 'node:http';
import fs from 'node:fs';
fs.writeFileSync('server.pid', String(process.pid));
process.on('SIGTERM', () => setTimeout(() => process.exit(0), ${exitAfter}));
http.createServer((_req, res) => res.end('ok')).listen(${port}, '127.0.0.1');
`,
  );
}

for (const shell of SHELLS) {
  for (const command of ['node server.mjs']) {
    test(`${shell}: the wrapped \`${command}\` holds Playwright's pipes until the server has exited`, async (t) => {
      const dir = mkTmp('styleproof-server-shutdown-');
      t.after(() => rmTmp(dir));
      const port = await freePort();
      slowServer(dir, port, 800);
      const wrapped = captureServerOutput({ command }, path.join(dir, 'out.log'), { platform: 'linux', debug: '' });
      // What Playwright's launchProcess does: its own process group, three pipes, wait for `close`.
      const child = spawn(shell, ['-c', wrapped.command], {
        cwd: dir,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const closed = new Promise((resolve) => child.on('close', resolve));
      for (let tries = 0; !fs.existsSync(path.join(dir, 'server.pid')) && tries < 200; tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 25));
      const pid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
      const started = Date.now();
      process.kill(-child.pid, 'SIGTERM');
      await closed;
      const waited = Date.now() - started;
      // The pipes close as the server exits. Where its parent shell already died on the signal (dash),
      // it is a zombie until reaped, and a zombie still answers kill(pid, 0): give that a moment.
      for (let tries = 0; alive(pid) && tries < 20; tries += 1) await new Promise((resolve) => setTimeout(resolve, 25));
      const serverAlive = alive(pid);
      if (serverAlive) process.kill(pid, 'SIGKILL');
      assert.equal(serverAlive, false, `the pipes closed after ${waited} ms while the server still ran`);
      assert.ok(waited >= 700, `waited ${waited} ms for a server that exits 800 ms after SIGTERM`);
    });
  }
}

test("a server with its own gracefulShutdown and a stderr redirect is waited for, and the next capture's port is free", async (t) => {
  const dir = mkNonGitTmp('styleproof-server-graceful-');
  t.after(() => rmTmp(dir));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.mkdirSync(path.join(dir, 'node_modules/@playwright'), { recursive: true });
  fs.symlinkSync(
    path.join(root, 'node_modules/@playwright/test'),
    path.join(dir, 'node_modules/@playwright/test'),
    'dir',
  );
  fs.mkdirSync(path.join(dir, 'e2e'));
  fs.writeFileSync(
    path.join(dir, 'e2e/styleproof.spec.ts'),
    `import { test } from '@playwright/test';\ntest('styleproof capture 1', async () => { await fetch('http://127.0.0.1:${port}/'); });\n`,
  );
  slowServer(dir, port, 1500);
  fs.writeFileSync(
    path.join(dir, 'playwright.styleproof.config.ts'),
    `export default { testDir: './e2e', webServer: { command: ${JSON.stringify(`"${process.execPath}" server.mjs 2>&1`)}, url: 'http://127.0.0.1:${port}/', gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 } } };`,
  );
  const capture = () =>
    spawnSync(process.execPath, [path.join(root, 'bin/styleproof-map.mjs')], {
      cwd: dir,
      env: { ...process.env, CI: '1', BASE_URL: '', STYLEPROOF_WORKERS: '1', DEBUG: '' },
      encoding: 'utf8',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
  const first = capture();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const pid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
  const serverAlive = alive(pid);
  if (serverAlive) process.kill(pid, 'SIGKILL');
  assert.equal(serverAlive, false, 'the server is gone when the capture returns, as on main');
  const second = capture();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.doesNotMatch(second.stdout + second.stderr, /already running/);
});

test('SIGTERM to a capture mid-run stops its wrapped server and removes the output file', async (t) => {
  const dir = mkNonGitTmp('styleproof-server-interrupt-');
  t.after(() => rmTmp(dir));
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.mkdirSync(path.join(dir, 'node_modules/@playwright'), { recursive: true });
  fs.symlinkSync(
    path.join(root, 'node_modules/@playwright/test'),
    path.join(dir, 'node_modules/@playwright/test'),
    'dir',
  );
  fs.mkdirSync(path.join(dir, 'e2e'));
  fs.writeFileSync(
    path.join(dir, 'e2e/styleproof.spec.ts'),
    `import { test } from '@playwright/test';\nimport fs from 'node:fs';\ntest('styleproof capture 1', async () => { fs.writeFileSync('waiting', ''); await new Promise(() => {}); });\n`,
  );
  slowServer(dir, port, 0);
  fs.writeFileSync(
    path.join(dir, 'playwright.styleproof.config.ts'),
    `export default { testDir: './e2e', webServer: { command: ${JSON.stringify(`"${process.execPath}" server.mjs 2>&1`)}, url: 'http://127.0.0.1:${port}/' } };`,
  );
  const child = spawn(process.execPath, [path.join(root, 'bin/styleproof-map.mjs')], {
    cwd: dir,
    env: { ...process.env, CI: '1', BASE_URL: '', STYLEPROOF_WORKERS: '1', DEBUG: '' },
    stdio: 'ignore',
  });
  const closed = new Promise((resolve) => child.on('close', resolve));
  for (let tries = 0; !fs.existsSync(path.join(dir, 'waiting')) && tries < 600; tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(path.join(dir, 'waiting')), 'the capture reached its test');
  const outputFile = path.join(
    os.tmpdir(),
    fs.readdirSync(os.tmpdir()).find((name) => name.startsWith(`styleproof-server-output-${child.pid}-`)) ?? 'none',
  );
  assert.ok(fs.existsSync(outputFile), 'the wrapped server writes its output file');
  const pid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
  child.kill('SIGTERM');
  await closed;
  for (let tries = 0; alive(pid) && tries < 100; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const serverAlive = alive(pid);
  if (serverAlive) process.kill(pid, 'SIGKILL');
  assert.equal(serverAlive, false, 'Playwright stops the server it started');
  assert.equal(fs.existsSync(outputFile), false, 'the output file is removed');
});

/**
 * A project whose config sets `gracefulShutdown`, run through `styleproof-map` with `CI` set and a
 * deadline: a command that never ends fails the test instead of hanging it. Returns whether the run
 * ended, its exit code, and which of the project's helper programs are still running or ever ran.
 */
async function gracefulRun(t, { command, extra, files }) {
  const dir = mkNonGitTmp('styleproof-server-graceful-parts-');
  const port = await freePort();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.mkdirSync(path.join(dir, 'node_modules/@playwright'), { recursive: true });
  fs.symlinkSync(
    path.join(root, 'node_modules/@playwright/test'),
    path.join(dir, 'node_modules/@playwright/test'),
    'dir',
  );
  fs.mkdirSync(path.join(dir, 'e2e'));
  fs.writeFileSync(
    path.join(dir, 'e2e/styleproof.spec.ts'),
    `import { test } from '@playwright/test';\ntest('styleproof capture 1', async () => { await fetch('http://127.0.0.1:${port}/'); });\n`,
  );
  const pidFile = (name) => `import fs from 'node:fs'; fs.writeFileSync('${name}.pid', String(process.pid));`;
  const programs = {
    'slow-build.mjs': `${pidFile('slow-build')} setTimeout(() => {}, 600000);`,
    'server.mjs': `${pidFile('server')} import http from 'node:http'; http.createServer((_q, r) => r.end('ok')).listen(${port}, '127.0.0.1');`,
    'slow-server.mjs': `${pidFile('server')} import http from 'node:http'; process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500)); http.createServer((_q, r) => r.end('ok')).listen(${port}, '127.0.0.1');`,
    'fallback.mjs': `${pidFile('fallback')} setInterval(() => {}, 1000);`,
    ...files,
  };
  for (const [name, text] of Object.entries(programs)) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(
    path.join(dir, 'playwright.styleproof.config.ts'),
    `export default { testDir: './e2e', webServer: { command: ${JSON.stringify(command)}, url: 'http://127.0.0.1:${port}/', ${extra} } };`,
  );
  const child = spawn(process.execPath, [path.join(root, 'bin/styleproof-map.mjs')], {
    cwd: dir,
    env: { ...process.env, CI: '1', BASE_URL: '', STYLEPROOF_WORKERS: '1', DEBUG: '' },
    stdio: 'ignore',
  });
  const pidOf = (name) => {
    const file = path.join(dir, `${name}.pid`);
    return fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  };
  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 20_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });
  const names = ['slow-build', 'server', 'fallback'];
  const running = names.filter((name) => pidOf(name) && alive(pidOf(name)));
  const ran = names.filter((name) => pidOf(name));
  t.after(() => {
    if (!exit) child.kill('SIGKILL');
    for (const name of names) if (pidOf(name) && alive(pidOf(name))) process.kill(pidOf(name), 'SIGKILL');
    rmTmp(dir);
  });
  return { ended: exit !== undefined, code: exit?.code, running, ran };
}

// #1620 maintainer review: under `gracefulShutdown` Playwright signals the group and waits. A shell
// kept alive through that signal went on to the command's next part; one that dies at once lets go
// of Playwright's pipes while a background server still stops. Unwrapped, each ends as on main.
for (const [name, command, extra, expected] of [
  [
    'a `;` command whose first part never ends',
    'node slow-build.mjs; node server.mjs',
    "timeout: 2000, gracefulShutdown: { signal: 'SIGTERM', timeout: 0 }",
    { code: 1, ran: ['slow-build'] },
  ],
  [
    'a two-line command whose first line never ends',
    'node slow-build.mjs\nnode server.mjs',
    "timeout: 2000, gracefulShutdown: { signal: 'SIGTERM', timeout: 0 }",
    { code: 1, ran: ['slow-build'] },
  ],
  [
    'an `||` command on a passing run',
    'node server.mjs || node fallback.mjs',
    "gracefulShutdown: { signal: 'SIGTERM', timeout: 0 }",
    { code: 0, ran: ['server'] },
  ],
  [
    'a background server and `wait`',
    'node slow-server.mjs 2>&1 & wait',
    "gracefulShutdown: { signal: 'SIGTERM', timeout: 10000 }",
    { code: 0, ran: ['server'] },
  ],
]) {
  test(`gracefulShutdown with ${name}: the run ends, nothing is left running, no later part starts`, async (t) => {
    const run = await gracefulRun(t, { command, extra });
    assert.equal(run.ended, true, 'the capture ends');
    assert.equal(run.code, expected.code);
    assert.deepEqual(run.running, [], 'nothing it started is still running when it returns');
    assert.deepEqual(run.ran, expected.ran, 'no part after the stop signal started');
  });
}

// #1621: a server with its own `gracefulShutdown` is not wrapped, so its standard output used to be
// lost. Playwright always pipes that output and only decides whether to report it, so StyleProof
// asks it to report the output under a marked name and holds every marked line, printing them only
// when the server does not start. The four commands above stop as they did; a run whose server
// starts prints exactly what it printed before.
test('gracefulShutdown: a server command that fails to start shows its own last output lines', async (t) => {
  const { status, output } = await project(t, { failure: 'start', graceful: true, env: { CI: '1' } });
  assert.equal(status, 1, output);
  assert.match(output, /Process from config\.webServer was not able to start/);
  assert.match(
    output,
    /\[WebServer\] Broken build, fix the error above\./,
    "Playwright's own stderr line, named as before",
  );
  assert.match(output, /the server command's output \(last 50 of 71 lines\):/);
  assert.match(output, /\[WebServer\] Error: cannot resolve \.\/tokens\.css from src\/Button\.css/);
  assert.doesNotMatch(output, /~styleproof-/, 'the mark never reaches the log');
});

for (const [name, reporter, ci] of [
  ['CI set, default (dot) reporter', undefined, '1'],
  ['CI unset, default (list) reporter', undefined, ''],
  ['list reporter', 'list', '1'],
  ['github reporter', 'github', '1'],
  ['junit reporter', 'junit', '1'],
  ['html and dot reporters', [['html', { open: 'never', outputFolder: 'html-report' }], ['dot']], '1'],
]) {
  test(`gracefulShutdown, ${name}: a server that starts and logs every request leaves its output out of the log`, async (t) => {
    const { status, output } = await project(t, { graceful: true, reporter, env: { CI: ci } });
    assert.equal(status, 0, output);
    assert.match(output, /5 passed|tests="5"/, 'the capture tests ran and requested pages');
    assert.doesNotMatch(output, SERVER_LINE, 'no request line the server printed during the run');
    assert.doesNotMatch(output, /build step/, 'no build line the server printed before it started');
    assert.doesNotMatch(output, /~styleproof-|the server command/);
  });
}

test('gracefulShutdown with a reporter that would keep the output: the config is left as it is, as before', async (t) => {
  for (const reporter of ['line', 'json', 'blob', [['list'], ['json']]]) {
    const { output } = await project(t, { failure: 'start', graceful: true, reporter, env: { CI: '1' } });
    assert.doesNotMatch(output, /tokens\.css|the server command/, JSON.stringify(reporter));
  }
});

test('captureServerOutput: holds a gracefulShutdown server only with a hold and a holding reporter', () => {
  const graceful = { command: 'node server.mjs', gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 } };
  const posix = { platform: 'linux', debug: '' };
  const dir = mkTmp('styleproof-hold-');
  try {
    const file = path.join(dir, 'out.log');
    assert.equal(captureServerOutput(graceful, file, posix), graceful, 'no hold: as before');
    assert.deepEqual(captureServerOutput(graceful, file, { ...posix, hold: { mark: '~styleproof-ab' } }), {
      ...graceful,
      stdout: 'pipe',
      name: 'WebServer~styleproof-ab',
    });
    assert.equal(fs.readFileSync(file, 'utf8'), '', 'an empty output file says the output is held');
    assert.equal(
      captureServerOutput({ ...graceful, name: 'App' }, file, { ...posix, hold: { mark: '~m' } }).name,
      'App~m',
    );
    for (const reporter of ['line', 'json', 'blob', './custom.mjs', [['dot'], ['json']], 'list,line'])
      assert.equal(captureServerOutput(graceful, file, { ...posix, hold: { mark: '~m', reporter } }), graceful);
    for (const kept of [
      { ...graceful, stdout: 'ignore' },
      { ...graceful, wait: { stdout: /ready/ } },
      { ...graceful, command: ['node'] },
    ])
      assert.equal(captureServerOutput(kept, file, { ...posix, hold: { mark: '~m' } }), kept);
    assert.equal(captureServerOutput(graceful, file, { platform: 'win32', debug: '', hold: { mark: '~m' } }), graceful);
    assert.equal(
      captureServerOutput(graceful, file, { platform: 'linux', debug: 'pw:webserver', hold: { mark: '~m' } }),
      graceful,
    );
  } finally {
    rmTmp(dir);
  }
});

test('serverOutputHoldMark: only where Playwright names the output and no other reporter gets it', () => {
  assert.equal(serverOutputHoldMark([], {}, '1.52.0', 'ab'), '~styleproof-ab');
  assert.equal(serverOutputHoldMark([], {}, '1.61.1', 'ab'), '~styleproof-ab');
  assert.equal(serverOutputHoldMark([], {}, '2.0.0', 'ab'), '~styleproof-ab');
  assert.equal(serverOutputHoldMark([], {}, '1.51.1', 'ab'), undefined, 'before 1.52 the name is ignored');
  assert.equal(serverOutputHoldMark([], {}, undefined, 'ab'), undefined);
  assert.equal(serverOutputHoldMark([], { PW_TEST_REPORTER: './r.mjs' }, '1.61.1', 'ab'), undefined);
  assert.equal(serverOutputHoldMark(['--reporter', 'dot'], {}, '1.61.1', 'ab'), '~styleproof-ab');
  assert.equal(serverOutputHoldMark(['--reporter=list,github'], {}, '1.61.1', 'ab'), '~styleproof-ab');
  assert.equal(serverOutputHoldMark(['--reporter', 'line'], {}, '1.61.1', 'ab'), undefined);
  assert.equal(serverOutputHoldMark(['--reporter=json'], {}, '1.61.1', 'ab'), undefined);
});

test('serverOutputTail relay: holds marked standard output, restores the name on standard error', () => {
  const tail = serverOutputTail(path.join(os.tmpdir(), 'styleproof-none'), '~styleproof-ab');
  assert.equal(tail.relay('stderr', '[WebServer~styleproof-ab] warn\n'), '[WebServer] warn\n');
  assert.equal(tail.relay('stdout', '[WebServer~styleproof-ab] build step 1\n'), '');
  assert.equal(tail.relay('stdout', '··\u001b[2m[App~styleproof-ab] \u001b[22mbuild step 2\n'), '··');
  assert.equal(tail.relay('stdout', '  1 passed (1.0s)\n'), '  1 passed (1.0s)\n');
  assert.equal(tail.relay('stdout', '[WebServer] not ours\n'), '[WebServer] not ours\n');
  tail.see('Error: Process from config.webServer was not able to start. Exit code: 1');
  assert.deepEqual(tail.failureLines('styleproof-map'), [
    "styleproof-map: the server command's output (2 lines):\n",
    '[WebServer] build step 1\n',
    '[WebServer] build step 2\n',
    'styleproof-map: the server command did not start; its own error is in its output above.\n',
  ]);
});

// Before Playwright 1.52 a server's `name` does not change the prefix of its reported lines, so a
// held line could not be told from the server's standard error: the capture does not hold there,
// and a run reads exactly as on main. A failed start shows Playwright's own lines and no tail.
test('gracefulShutdown under a Playwright before 1.52: nothing changes, as on main', async (t) => {
  const failed = await project(t, { failure: 'start', graceful: true, playwrightVersion: '1.51.1', env: { CI: '1' } });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /Process from config\.webServer was not able to start/);
  assert.match(failed.output, /\[WebServer\] Broken build, fix the error above\./);
  assert.doesNotMatch(failed.output, /tokens\.css|the server command|~styleproof-/);
  const passing = await project(t, { graceful: true, playwrightVersion: '1.51.1', env: { CI: '1' } });
  assert.equal(passing.status, 0, passing.output);
  assert.match(passing.output, /5 passed/);
  assert.doesNotMatch(passing.output, SERVER_LINE);
  assert.doesNotMatch(passing.output, /build step|~styleproof-/);
  // The same project reporting 1.52.0 holds the output and shows the tail.
  const held = await project(t, { failure: 'start', graceful: true, playwrightVersion: '1.52.0', env: { CI: '1' } });
  assert.match(held.output, /\[WebServer\] Error: cannot resolve \.\/tokens\.css from src\/Button\.css/);
});

// Playwright adds a terminal reporter of its own when none of the configured ones prints: `dot` with
// CI set, `line` with CI unset. Holding keeps `dot` as it is but not `line`, so a config with no `dot`
// or `list` holds only with CI set.
test('reportersHoldServerOutput: only where the terminal reporter is dot, list or github', () => {
  for (const [reporter, ci, holds] of [
    [undefined, '', true],
    [undefined, '1', true],
    ['dot', '', true],
    ['list', '', true],
    ['github', '1', true],
    ['github', '', false],
    ['html', '1', true],
    ['html', '', false],
    [[['html', { open: 'never' }], ['list']], '', true],
    ['null', '', false],
    [[['junit', { outputFile: 'j.xml' }]], '', false],
    ['line', '1', false],
    ['json', '1', false],
    ['blob', '1', false],
    ['./custom.mjs', '1', false],
    [[['list'], ['./custom.mjs']], '1', false],
    ['list,line', '1', false],
  ])
    assert.equal(reportersHoldServerOutput(reporter, ci), holds, `${JSON.stringify(reporter)} CI=${ci}`);
  assert.equal(serverOutputHoldMark(['--reporter=html'], { CI: '' }, '1.61.1', 'ab'), undefined);
  assert.equal(serverOutputHoldMark(['--reporter=html'], { CI: '1' }, '1.61.1', 'ab'), '~styleproof-ab');
});
