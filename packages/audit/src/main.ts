import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { runCli } from './cli';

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

const code = runCli(
  process.argv.slice(2),
  {
    size: (path) => statSync(path).size,
    read: (path) => readFileSync(path, 'utf8'),
    write: (path, text, mode) => {
      if (mode === undefined) writeFileSync(path, text, 'utf8');
      else writeFileSync(path, text, { encoding: 'utf8', mode });
    },
    writeExclusive: (path, text, mode) => {
      writeFileSync(path, text, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}), flag: 'wx' });
    },
    exists: (path) => existsSync(path),
    remove: (path) => {
      unlinkSync(path);
    },
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
  },
  readVersion(),
);

process.exit(code);
