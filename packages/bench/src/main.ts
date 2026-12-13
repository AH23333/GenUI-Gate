import { readFileSync } from 'node:fs';
import { runBenchCli } from './cli';
import type { CliIo } from './cli';
import { CORPUS } from './corpus';

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version !== '') return pkg.version;
  } catch {
    // fall through to placeholder
  }
  return '0.0.0';
}

const io: CliIo = {
  read(path) {
    return readFileSync(path, 'utf8');
  },
  stdout(text) {
    process.stdout.write(text);
  },
  stderr(text) {
    process.stderr.write(text);
  },
};

process.exitCode = runBenchCli(process.argv.slice(2), io, readVersion(), CORPUS);
