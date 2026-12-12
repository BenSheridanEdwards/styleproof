import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

/** Resolve the same explicit config (or default config directory) the Playwright CLI uses. */
export function capturePlaywrightConfig(args: readonly string[], cwd: string): string | undefined {
  let configPath = '.';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--config' || arg === '-c') configPath = args[++i];
    else if (arg.startsWith('--config=')) configPath = arg.slice('--config='.length);
    else if (arg.startsWith('-c')) configPath = arg.slice(2);
  }
  const location = path.resolve(cwd, configPath);
  if (!fs.existsSync(location)) throw new Error(`Playwright config does not exist: ${location}`);
  if (!fs.statSync(location).isDirectory()) return location;
  return ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs']
    .map((ext) => path.join(location, `playwright.config.${ext}`))
    .find((file) => fs.existsSync(file));
}

/** Translate Playwright's webServer ownership error without exposing URL credentials or query data. */
export function captureServerRefusal(output: string): string | undefined {
  const match = /\b(https?:\/\/\S+) is already used\b/.exec(stripVTControlCharacters(output));
  if (!match) return undefined;
  const address = new URL(match[1]);
  return (
    `a server is already running at ${address.origin}${address.pathname}, so this commit's build would not be the one captured; ` +
    'stop that server or pass --external-server to capture it deliberately. ' +
    'For styleproof ci or the Action, set BASE_URL to opt into that server.'
  );
}

/** How many of the server command's last output lines a failed start shows. */
const SERVER_OUTPUT_TAIL_LINES = 50;
/** The longest a shown server line may be before it is cut. */
const SERVER_OUTPUT_LINE_CHARS = 500;
/** How much of the end of the server's output file is read for the tail. */
const SERVER_OUTPUT_TAIL_BYTES = 256 * 1024;

type WebServerOptions = {
  command?: unknown;
  stdout?: unknown;
  wait?: { stdout?: unknown };
  gracefulShutdown?: unknown;
  name?: unknown;
};

/** True when `DEBUG` turns on Playwright's `pw:webserver` channel, which prints the server's output. */
function webServerDebugEnabled(debug: string | undefined): boolean {
  let enabled = false;
  for (const pattern of (debug ?? '').split(/[\s,]+/).filter(Boolean)) {
    const skip = pattern.startsWith('-');
    const source = (skip ? pattern.slice(1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
    if (new RegExp(`^${source}$`).test('pw:webserver')) {
      if (skip) return false;
      enabled = true;
    }
  }
  return enabled;
}

/**
 * Inside the capture's Playwright config: send each server command's standard output, which
 * Playwright ignores by default, to `outputFile` instead, so a server that fails to start can
 * show its own error (#1615). Nothing of it reaches Playwright's reporter, so a run whose server
 * starts logs exactly what it always did. The config keeps its choice when any server sets
 * `stdout` or waits on `wait.stdout`, when `DEBUG` makes Playwright print that output, and on
 * Windows, whose shell is left as it is.
 *
 * A server whose configured `gracefulShutdown` (`configured`, the config before StyleProof's own
 * coverage settings) is set is not wrapped: Playwright then signals the command's process group and
 * waits for its pipes to close, and only the command itself, unwrapped, stops exactly as it does
 * without StyleProof (#1620 review). Without it Playwright kills the group outright, which the wrap
 * does not change. StyleProof's coverage adds a `gracefulShutdown` only to a single program with no
 * redirect, which keeps Playwright's pipes itself, so wrapping it stops as before.
 *
 * For such a server `hold` keeps the output without a shell (#1621). Playwright always pipes the
 * server's standard output and only decides whether to report it, so `stdout: 'pipe'` changes
 * nothing about how the process runs or stops. The server's `name` carries `hold.mark`, and
 * `styleproof-map` holds every line that carries it instead of printing it, then shows them only
 * if the server fails to start (see `serverOutputTail`). That needs a reporter that writes the
 * output to the terminal or ignores it (`reportersHoldServerOutput`); with any other the config is
 * left as it is, as on main.
 */
export function captureServerOutput<T>(
  webServer: T,
  outputFile: string,
  {
    configured = webServer,
    platform = process.platform,
    debug = process.env.DEBUG,
    hold,
  }: { configured?: unknown; platform?: string; debug?: string; hold?: ServerOutputHold } = {},
): T {
  const servers = (Array.isArray(webServer) ? webServer : [webServer]) as unknown[];
  const options = servers.filter((server): server is WebServerOptions => typeof server === 'object' && server !== null);
  const configuredServers = (Array.isArray(configured) ? configured : [configured]) as unknown[];
  const graceful = configuredServers.some(
    (server) =>
      typeof server === 'object' && server !== null && (server as WebServerOptions).gracefulShutdown !== undefined,
  );
  const unchanged =
    platform === 'win32' ||
    webServerDebugEnabled(debug) ||
    options.length === 0 ||
    options.some(
      (server) =>
        typeof server.command !== 'string' || server.stdout !== undefined || server.wait?.stdout !== undefined,
    );
  if (unchanged) return webServer;
  if (graceful)
    return hold && reportersHoldServerOutput(hold.reporter) ? held(webServer, options, outputFile, hold) : webServer;
  const quotedFile = `'${outputFile.replaceAll("'", "'\\''")}'`;
  // A newline before the closing parenthesis ends any trailing comment in the command.
  const redirected = options.map((server) => ({
    ...server,
    command: `(\n${String(server.command)}\n) >> ${quotedFile}`,
  }));
  return (Array.isArray(webServer) ? redirected : redirected[0]) as T;
}

/** What `styleproof-map` passes to hold a `gracefulShutdown` server's output: the run's mark, and the config's `reporter`. */
export type ServerOutputHold = { mark: string; reporter?: unknown };

/** Built-in reporters with which holding keeps every output as it is: they write a server's reported
 *  output to the terminal as it came, or ignore it. Not `line`, which writes cursor moves and a blank
 *  line around it; not `json` or `blob`, whose reports carry the config or the output; not a custom
 *  reporter, which may do anything with it. */
const HOLDING_REPORTERS = new Set(['dot', 'list', 'github', 'junit', 'html', 'null']);

/**
 * True when every reporter (a config `reporter` or a `--reporter` value) is one that holding can keep
 * out of every output. When none of them writes to the terminal (html, null, github outside GitHub
 * Actions, a file-only json or junit), Playwright adds one of its own: `dot` with `CI` set, which
 * holding keeps as it is, and `line` with `CI` unset, which it cannot. Only `dot` or `list` named, or
 * `CI` set, rules `line` out.
 */
export function reportersHoldServerOutput(reporter: unknown, ci: string | undefined = process.env.CI): boolean {
  if (reporter === undefined) return true;
  const names = (
    typeof reporter === 'string'
      ? reporter.split(',')
      : Array.isArray(reporter)
        ? reporter.map((entry: unknown) => (Array.isArray(entry) ? entry[0] : entry))
        : [reporter]
  ).map((name) => (typeof name === 'string' ? name.trim() : name));
  if (!names.every((name) => typeof name === 'string' && HOLDING_REPORTERS.has(name))) return false;
  return Boolean(ci) || names.some((name) => name === 'dot' || name === 'list');
}

/**
 * The mark `styleproof-map` passes as `hold`, or undefined where holding cannot keep a run's output
 * as it is: Playwright before 1.52 ignores a server's `name`; `PW_TEST_REPORTER` adds a reporter of
 * its own; a `--reporter` value outside the holding reporters gets the output.
 */
export function serverOutputHoldMark(
  playwrightArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  playwrightVersion: string | undefined,
  token: string,
): string | undefined {
  const [major, minor] = (playwrightVersion ?? '').split('.').map(Number);
  if (!(major > 1 || (major === 1 && minor >= 52))) return undefined;
  if (env.PW_TEST_REPORTER) return undefined;
  for (let i = 0; i < playwrightArgs.length; i++) {
    const arg = playwrightArgs[i];
    const value = arg === '--reporter' ? playwrightArgs[++i] : arg.startsWith('--reporter=') ? arg.slice(11) : null;
    if (value !== null && !reportersHoldServerOutput(value ?? '', env.CI)) return undefined;
  }
  return `~styleproof-${token}`;
}

/** Report each server's standard output under a name carrying `mark`; the empty output file says it is held. */
function held<T>(webServer: T, options: WebServerOptions[], outputFile: string, hold: ServerOutputHold): T {
  fs.closeSync(fs.openSync(outputFile, 'a'));
  const named = options.map((server) => ({
    ...server,
    stdout: 'pipe',
    name: `${typeof server.name === 'string' ? server.name : 'WebServer'}${hold.mark}`,
  }));
  return (Array.isArray(webServer) ? named : named[0]) as T;
}

/** C0 and C1 control characters other than tab: a terminal or log viewer may act on them. */
function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
}

/** A server output line made safe to print: escape sequences and other control bytes out, length capped. */
function printableServerLine(line: string): string {
  const plain = [...stripVTControlCharacters(line)].filter((character) => !isControlCharacter(character)).join('');
  return plain.length > SERVER_OUTPUT_LINE_CHARS
    ? `${plain.slice(0, SERVER_OUTPUT_LINE_CHARS)}… (${plain.length - SERVER_OUTPUT_LINE_CHARS} more characters)`
    : plain;
}

/** The last lines of the server's output file and how many lines it holds in all. */
function serverOutputTailOf(outputFile: string): { lines: string[]; total: number } | undefined {
  let descriptor: number;
  try {
    descriptor = fs.openSync(outputFile, 'r');
  } catch {
    return undefined;
  }
  try {
    const { size } = fs.fstatSync(descriptor);
    let total = 0;
    const chunk = Buffer.alloc(64 * 1024);
    let lastByte = 0x0a;
    for (let position = 0; position < size; position += chunk.length) {
      const read = fs.readSync(descriptor, chunk, 0, chunk.length, position);
      for (let index = 0; index < read; index += 1) if (chunk[index] === 0x0a) total += 1;
      if (read > 0) lastByte = chunk[read - 1];
    }
    if (lastByte !== 0x0a) total += 1;
    const start = Math.max(0, size - SERVER_OUTPUT_TAIL_BYTES);
    const tail = Buffer.alloc(size - start);
    fs.readSync(descriptor, tail, 0, tail.length, start);
    const lines = tail.toString('utf8').replace(/\n$/, '').split('\n');
    // The first line read may start mid-line: drop it, unless it is the only one (its end is shown).
    if (start > 0 && lines.length > 1) lines.shift();
    else if (start > 0) lines[0] = `…${lines[0]}`;
    return { lines: size === 0 ? [] : lines.slice(-SERVER_OUTPUT_TAIL_LINES), total: size === 0 ? 0 : total };
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * The capture side of {@link captureServerOutput}: `see` notes Playwright's own report that the
 * server did not start or was not ready in time, and `failureLines` gives what to print once the
 * capture has failed — the server command's last lines and a one-line pointer — or nothing when
 * the server started or its output was left to Playwright.
 *
 * With `mark` (see `ServerOutputHold`), `relay` gives what to print of each line Playwright wrote:
 * a standard-output line reported under the marked name is held, with only what the reporter wrote
 * before it on that line kept, and a standard-error line gets its name back, so a run whose server
 * starts prints exactly what it does without the mark.
 */
export function serverOutputTail(outputFile: string, mark?: string) {
  let failure: 'start' | 'timeout' | undefined;
  const kept: string[] = [];
  let keptTotal = 0;
  // Playwright prefixes each reported line with `[name] `, dimmed when it writes colour.
  const markedPrefix = mark
    ? new RegExp(
        `(?:\\u001b\\[2m)?\\[[^\\]\\n]*${mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\] (?:\\u001b\\[22m)?`,
        'g',
      )
    : undefined;
  return {
    relay(stream: 'stdout' | 'stderr', line: string): string {
      if (!mark || !markedPrefix || !line.includes(mark)) return line;
      if (stream === 'stderr') return line.replaceAll(mark, '');
      const [before, ...server] = line.split(markedPrefix);
      for (const part of server) {
        kept.push(part.replace(/\r?\n$/, ''));
        keptTotal += 1;
        if (kept.length > SERVER_OUTPUT_TAIL_LINES) kept.shift();
      }
      return before;
    },
    see(line: string): void {
      const plain = stripVTControlCharacters(line);
      if (/\bTimed out waiting \d+ms from config\.webServer\b/.test(plain)) failure = 'timeout';
      else if (/\bfrom config\.webServer (?:was not able to start|exited early)\b/.test(plain)) failure ??= 'start';
    },
    failureLines(command: string): string[] {
      if (!failure) return [];
      const tail = keptTotal ? { lines: kept, total: keptTotal } : serverOutputTailOf(outputFile);
      if (!tail) return [];
      const what =
        failure === 'timeout'
          ? 'the server command was not ready before its timeout'
          : 'the server command did not start';
      if (tail.total === 0) return [`${command}: ${what} and printed nothing on its standard output\n`];
      const lines = `line${tail.total === 1 ? '' : 's'}`;
      const shown =
        tail.lines.length < tail.total
          ? `last ${tail.lines.length} of ${tail.total} ${lines}`
          : `${tail.total} ${lines}`;
      return [
        `${command}: the server command's output (${shown}):\n`,
        ...tail.lines.map((line) => `[WebServer] ${printableServerLine(line)}\n`),
        `${command}: ${what}; its own error is in its output above.\n`,
      ];
    },
  };
}
