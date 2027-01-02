import { join, resolve } from 'node:path';
import {
  generateAttestationKeyPair,
  signLedgerAnchor,
  verifyLedgerAnchor,
} from '@genui/attest';
import type { LedgerAnchor, LedgerAnchorCheck } from '@genui/attest';
import type { PolicyEvaluator } from '@genui/gate';
import { sha256Hex } from '@genui/ir';
import { inspectLedger } from '@genui/tx';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
  evaluatePolicy,
  PolicyCompileError,
} from '@genui/policy';
import type { PolicyDocument } from '@genui/policy';
import { AuditBundleUnavailableError, buildAuditBundle, isAuditBundle, verifyAuditBundle } from './attest';
import type { AuditAttestationBundle, AuditBundleCheck } from './attest';
import { auditExitCode, runAudit } from './analyze';
import { renderGithub } from './github';
import { renderHtml } from './html';
import { renderJson, renderText } from './report';
import type { PolicyMeta } from './types';

export const MAX_INPUT_BYTES = 16 * 1024 * 1024;

function sameFilePath(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  if (left === right) return true;
  return process.platform === 'win32' && left.toLowerCase() === right.toLowerCase();
}

/** Strip a leading UTF-8 BOM so Windows-saved JSON files parse (matches the spec-reader path). */
function stripBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/** Builtin policy packs addressable by name: `--policy security`. */
const BUILTIN_POLICIES: Record<string, PolicyDocument> = {
  a11y: BASELINE_A11Y,
  security: BASELINE_SECURITY,
  'dark-pattern': BASELINE_DARKPATTERN,
};

export const USAGE = `Usage: genui-audit [options] <spec-file>
       genui-audit keygen [dir]
       genui-audit verify <bundle.json> --key <public-key.pem> [--spec <file>]
                           [--policy <name|file>]
       genui-audit ledger <ledger.json> [--key <public-key.pem> --anchor <anchor.json>]
                          [--sign <private-key.pem> --anchor-out <file>]

Audit an A2UI spec (single message, message array, JSONL, or example wrapper)
and print a GenUI Gate quality report.

Options:
   --json     Print the report as JSON instead of text
   --github   Print GitHub Actions annotations (workflow commands) instead of
              text: blocked surfaces and blocking rule hits become ::error,
              shadow hits and adapter issues become ::warning — shown inline
              in PR diffs when run inside GitHub Actions. Exit codes are
              unchanged. Mutually exclusive with --json.
   --html <file>
              Additionally write a self-contained HTML report to <file>:
              inline styles, no scripts, no external resources - safe to
              attach to issues or host anywhere. Stdout is unchanged.
   --policy <name|file>
              Evaluate a policy pack against every surface. Builtin packs:
                a11y          baseline accessibility (heading order, landmarks, focus,
                              image-alt, interactive-name, field-label, document lang,
                              media alt, empty text, autofocus) + enforce: focus hijack,
                              contradictory slider range, empty choice/tabs controls
                security      prompt injection (text/action payloads) + cloaked text
                dark-pattern  fake urgency / fake scarcity / confirmshaming (DSA/FTC)
              Annotation-dependent rules run in shadow mode: hits are recorded,
              never block. The a11y pack's four structural-contradiction rules
              enforce and block (focus hijack, broken controls).
              Alternatively pass a path to a custom policy document (JSON).
   --attest <private-key.pem>
              Sign the audit: read the PKCS8 ed25519 signing key and write an
              attestation bundle - one signature per live rendered surface,
              binding (gate version, policy hash, IR hash, verdict) - to the
              file given by --attest-out. Generate keys with
              "genui-audit keygen". Stdout and the exit code are unchanged.
   --attest-out <file>
              Output path for the attestation bundle (required with --attest).
   --help     Show this help and exit
   --version  Print the CLI version and exit

Exit codes (audit mode):
   0  audit passed (no parse error, at least one surface record, no blocked live surface)
   1  usage or file I/O error
   2  audit blocked (parse error, no surfaces at all, or a blocked surface)

Inputs larger than ${MAX_INPUT_BYTES} bytes (${MAX_INPUT_BYTES / (1024 * 1024)} MiB) are rejected with exit 1.

Subcommands:
   keygen [dir]
              Generate a fresh ed25519 key pair for signing and verifying
              audit attestations. Writes two PEM files into <dir> (default:
              the current directory), refusing to overwrite existing files:
                genui-signing.pem    PKCS8 private key - the signing
                                     capability, keep it secret
                genui-verifying.pem  SPKI public key - distribute to consumers
              Prints the verifying key fingerprint (sha256 of the PEM) so
              consumers can pin it.
   verify <bundle.json> --key <public-key.pem> [--spec <file>] [--policy <name|file>]
              Verify a signed attestation bundle: format, ed25519 signatures
              and wrapper consistency; with --spec also the input binding
               (input sha256), per-surface coverage and verdict
               reproducibility against a re-run audit (the bundle's policy
               pack must be passed with --policy in that mode).
               Exit codes: 0 verified, 1 usage/caller-configuration or file I/O error,
               2 verification failed.
   ledger <ledger.json> [--key <public-key.pem> --anchor <anchor.json>]
                        [--sign <private-key.pem> --anchor-out <file>]
               Forensic inspection of a hash-chained event ledger exported
               by a GenUI-Gate session (@genui/session
               ProposalSession.forensicLedger()): entry shape, sha256 chain
               integrity (per-entry hash, prevHash links), tip hash and
               per-kind counts. Optionally anchor the intact ledger with an
               ed25519 tip signature (--sign + --anchor-out) or verify an
               existing anchor against the ledger's tip and entry count
               (--key + --anchor).
               Exit codes: 0 intact (and anchor verified or written), 1 usage
               or file I/O error, 2 ledger or anchor verification failed.
`;


export interface CliIo {
  size(path: string): number;
  read(path: string): string;
  /** Optional POSIX creation mode (e.g. 0o600 for a private signing key); omitted = runtime default. */
  write(path: string, text: string, mode?: number): void;
  /** Create a new file without replacing an existing path (keygen safety). */
  writeExclusive?(path: string, text: string, mode?: number): void;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Optional existence probe (keygen refuses to overwrite key files when provided). */
  exists?(path: string): boolean;
  /** Optional cleanup hook (keygen rolls back a half-written key pair when provided alongside exists). */
  remove?(path: string): void;
}

type LoadedPolicy = { ok: true; policy: PolicyEvaluator; meta: PolicyMeta } | { ok: false; error: string };

/**
 * Shared byte cap for every file the CLI reads (specs, bundles, keys, policy
 * files, ledgers, anchors). Returns a caller-facing message when the file is
 * larger than MAX_INPUT_BYTES, or undefined when it may be read.
 */
function inputSizeError(io: CliIo, path: string, label: string): string | undefined {
  const bytes = io.size(path);
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    return `${label} "${safeText(path)}" has an invalid size (expected a non-negative safe integer)`;
  }
  if (bytes > MAX_INPUT_BYTES) {
    return `${label} "${safeText(path)}" is ${bytes} bytes, exceeding the input limit of ${MAX_INPUT_BYTES} bytes`;
  }
  return undefined;
}

/**
 * Resolve a --policy value: builtin pack name or a JSON policy document path.
 * Fail-closed: any read/parse/compile failure surfaces as a usage error (exit 1),
 * never as a silently-missing policy.
 */
function loadPolicy(value: string, io: CliIo): LoadedPolicy {
  let document: PolicyDocument;
  // own-property 查表：value 来自 argv（--policy 参数），原型名（'constructor'/
  // '__proto__' 等）裸查表会命中原型链非 undefined → 非法 document 静默编译成
  // 空 policy（违反本函数 fail-closed 注释）——必须走 Object.hasOwn（KAN-062 同类，KAN-065）。
  const builtin = Object.hasOwn(BUILTIN_POLICIES, value) ? BUILTIN_POLICIES[value] : undefined;
  if (builtin !== undefined) {
    document = builtin;
  } else {
    let raw: string;
    try {
      const tooLarge = inputSizeError(io, value, 'policy file');
      if (tooLarge !== undefined) return { ok: false, error: tooLarge };
      raw = io.read(value);
    } catch (error) {
      const detail = errorDetail(error);
      return { ok: false, error: `cannot read policy file "${safeText(value)}"${detail}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(raw));
    } catch {
      return { ok: false, error: `policy file "${safeText(value)}" is not valid JSON` };
    }
    // Boundary cast: compilePolicy validates the closed field set and rejects
    // anything malformed (PolicyCompileError carries every issue).
    document = parsed as PolicyDocument;
  }
  try {
    const compiled = compilePolicy(document);
    return {
      ok: true,
      policy: (ir) => evaluatePolicy(compiled, ir),
      meta: { policyHash: compiled.policyHash, ruleCount: compiled.rules.length },
    };
  } catch (error) {
    if (error instanceof PolicyCompileError) {
      return { ok: false, error: `invalid policy document: ${safeText(error.message)}` };
    }
    throw error;
  }
}

const KEYGEN_USAGE = `Usage: genui-audit keygen [dir]

Generate a fresh ed25519 key pair for signing and verifying audit
attestations. Writes two PEM files into <dir> (default: the current
directory), refusing to overwrite existing files:

  genui-signing.pem    PKCS8 private key - the signing capability, keep it secret
  genui-verifying.pem  SPKI public key - distribute to consumers

Prints the verifying key fingerprint (sha256 of the PEM) so consumers can
pin it.

Exit codes: 0 keys written, 1 usage or file I/O error.
`;

const VERIFY_USAGE = `Usage: genui-audit verify <bundle.json> --key <public-key.pem> [--spec <file>]
                          [--policy <name|file>]

Verify a signed audit attestation bundle: format, ed25519 signatures and
wrapper consistency; with --spec also the input binding (input sha256),
per-surface coverage and verdict reproducibility against a re-run audit
(the bundle's policy pack must be passed with --policy in that mode).

Options:
   --key <file>    SPKI public key PEM the signatures must verify against
                   (required)
   --spec <file>   Re-run the audit against this spec file and check the
                   bindings. Without --spec only the signatures and bundle
                   format are checked.
   --policy <name|file>
                   Policy pack used at signing time; required with --spec
                   when the bundle was signed with a policy pack. Builtin
                   packs: a11y, security, dark-pattern (or a custom policy
                   document path).

Exit codes: 0 verified, 1 usage/caller-configuration or file I/O error, 2 verification failed.
`;

/** Read an option value; a following flag or empty token is never a value (prevents swallowing options). */
function optionValue(argv: string[], index: number): string | undefined {
  const value = argv[index + 1];
  if (value === undefined || value.trim() === '' || value.startsWith('-')) return undefined;
  return value;
}

/** Value options may appear at most once; callers report a usage error on duplicates. */
function claimOption(seen: Set<string>, flag: string): boolean {
  if (seen.has(flag)) return false;
  seen.add(flag);
  return true;
}

function readOwnDataField(target: unknown, key: string, label: string): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function findCliMethod(
  target: unknown,
  key: string,
  label: string,
  listedOwnKeys: ReadonlySet<string>,
): { present: false } | { present: true; fn: (...args: unknown[]) => unknown } {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    throw new RangeError(`${label}.${key} must be a method`);
  }
  let current: object | null = target as object;
  let isOwnLevel = true;
  while (current !== null) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, key);
    } catch {
      throw new RangeError(`${label}.${key} must be a readable method`);
    }
    if (descriptor === undefined) {
      // A stateful Proxy that lists a method in ownKeys and then hides its
      // descriptor must fail loud instead of falling back to a prototype
      // method (or treating optional writeExclusive/exists/remove as absent).
      if (isOwnLevel && listedOwnKeys.has(key)) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
    } else {
      if (!('value' in descriptor)) throw new RangeError(`${label}.${key} must be a data method`);
      if (descriptor.value === undefined) return { present: false };
      if (typeof descriptor.value !== 'function') {
        throw new RangeError(`${label}.${key} must be a function`);
      }
      return { present: true, fn: descriptor.value as (...args: unknown[]) => unknown };
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      throw new RangeError(`${label}.${key} must be a readable method`);
    }
    isOwnLevel = false;
  }
  return { present: false };
}

function snapshotCliIoKeys(io: unknown): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(io as object);
  } catch {
    throw new RangeError('cli io must be an object with readable own keys');
  }
  const listedKeys = new Set<string>();
  for (const key of keys) {
    if (typeof key === 'string') listedKeys.add(key);
  }
  return listedKeys;
}

function snapshotCliIo(io: CliIo): CliIo {
  if (io === null || typeof io !== 'object') {
    throw new RangeError('cli io must be an object with readable own keys');
  }
  let isArrayIo = false;
  try {
    isArrayIo = Array.isArray(io);
  } catch {
    throw new RangeError('cli io must be an object with readable own keys');
  }
  if (isArrayIo) throw new RangeError('cli io must be an object with readable own keys');
  const listedOwnKeys = snapshotCliIoKeys(io);
  const requireMethod = (key: string): ((...args: unknown[]) => unknown) => {
    const found = findCliMethod(io, key, 'cli io', listedOwnKeys);
    if (!found.present) throw new RangeError(`cli io.${key} must be a method`);
    return found.fn;
  };
  const sizeFn = requireMethod('size');
  const readFn = requireMethod('read');
  const writeFn = requireMethod('write');
  const writeExclusive = findCliMethod(io, 'writeExclusive', 'cli io', listedOwnKeys);
  const stdoutFn = requireMethod('stdout');
  const stderrFn = requireMethod('stderr');
  const exists = findCliMethod(io, 'exists', 'cli io', listedOwnKeys);
  const remove = findCliMethod(io, 'remove', 'cli io', listedOwnKeys);
  return {
    size: (path: string) => sizeFn.call(io, path) as number,
    read: (path: string) => readFn.call(io, path) as string,
    write: (...args: [path: string, text: string, mode?: number]) => {
      writeFn.apply(io, args);
    },
    ...(writeExclusive.present
      ? {
          writeExclusive: (...args: [path: string, text: string, mode?: number]) => {
            writeExclusive.fn.apply(io, args);
          },
        }
      : {}),
    stdout: (text: string) => {
      stdoutFn.call(io, safeTerminalOutput(text));
    },
    stderr: (text: string) => {
      stderrFn.call(io, safeTerminalOutput(text));
    },
    ...(exists.present
      ? { exists: (path: string) => exists.fn.call(io, path) as boolean }
      : {}),
    ...(remove.present
      ? {
          remove: (path: string) => {
            remove.fn.call(io, path);
          },
        }
      : {}),
  };
}

function snapshotArgv(argv: string[]): string[] {
  if (argv === null || typeof argv !== 'object') throw new RangeError('cli argv must be an array');
  let isArray: boolean;
  try {
    isArray = Array.isArray(argv);
  } catch {
    throw new RangeError('cli argv must be an array');
  }
  if (!isArray) throw new RangeError('cli argv must be an array');
  const length = readOwnDataField(argv, 'length', 'cli argv');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('cli argv must have a readable length');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(argv as object);
  } catch {
    throw new RangeError('cli argv must not carry extra properties');
  }
  let indexCount = 0;
  for (const key of ownKeys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError('cli argv must not carry extra properties');
  }
  if (indexCount !== length) {
    throw new RangeError('cli argv must not be sparse');
  }
  const safeArgv: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const value = readOwnDataField(argv, String(index), 'cli argv');
    if (typeof value !== 'string') throw new RangeError('cli argv must contain own data strings');
    safeArgv.push(value);
  }
  return safeArgv;
}
/** Pure CLI core: returns the process exit code, performs no I/O itself. */
export function runCli(argv: string[], io: CliIo, version: string): number {
  const safeArgv = snapshotArgv(argv);
  const safeIo = snapshotCliIo(io);
  if (typeof version !== 'string') {
    throw new RangeError('cli version must be a string');
  }
  if (safeTerminalOutput(version).trim() === '') {
    throw new RangeError('cli version must be a non-empty string');
  }
  argv = safeArgv;
  io = safeIo;
  if (argv[0] === 'keygen') return runKeygen(argv.slice(1), io);
  if (argv[0] === 'verify') return runVerify(argv.slice(1), io);
  if (argv[0] === 'ledger') return runLedger(argv.slice(1), io, version);
  let json = false;
  let github = false;
  let htmlPath: string | undefined;
  let attestKeyPath: string | undefined;
  let attestOutPath: string | undefined;
  let policy: PolicyEvaluator | undefined;
  let policyMeta: PolicyMeta | undefined;
  let policyFilePath: string | undefined;
  const seenValueOptions = new Set<string>();
  const files: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--github') {
      github = true;
    } else if (arg === '--html') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit: --html requires a value (HTML report output path)\n\n${USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit: duplicate option "${safeText(arg)}"\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      htmlPath = value;
    } else if (arg === '--attest') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit: --attest requires a value (signing key PEM path)\n\n${USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit: duplicate option "${safeText(arg)}"\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      attestKeyPath = value;
    } else if (arg === '--attest-out') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit: --attest-out requires a value (attestation bundle output path)\n\n${USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit: duplicate option "${safeText(arg)}"\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      attestOutPath = value;
    } else if (arg === '--help' || arg === '-h') {
      io.stdout(USAGE);
      return 0;
    } else if (arg === '--version') {
      io.stdout(`${safeText(version)}\n`);
      return 0;
    } else if (arg === '--policy') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit: --policy requires a value (builtin pack name or policy file path)\n\n${USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit: duplicate option "${safeText(arg)}"\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      const builtinPolicy = Object.hasOwn(BUILTIN_POLICIES, value);
      const loaded = loadPolicy(value, io);
      if (!loaded.ok) {
        io.stderr(`genui-audit: ${safeText(loaded.error)}\n`);
        return 1;
      }
      policy = loaded.policy;
      policyMeta = loaded.meta;
      policyFilePath = builtinPolicy ? undefined : value;
    } else if (arg.startsWith('-')) {
      io.stderr(`genui-audit: unknown option "${safeText(arg)}"\n\n${USAGE}`);
      return 1;
    } else {
      files.push(arg);
    }
  }
  if (files.length === 0) {
    io.stderr(USAGE);
    return 1;
  }
  if (json && github) {
    io.stderr('genui-audit: --json and --github are mutually exclusive (both set the stdout report format)\n');
    return 1;
  }
  if ((attestKeyPath !== undefined) !== (attestOutPath !== undefined)) {
    io.stderr('genui-audit: --attest and --attest-out must be used together\n');
    return 1;
  }
  if (
    htmlPath !== undefined &&
    attestOutPath !== undefined &&
    sameFilePath(htmlPath, attestOutPath)
  ) {
    io.stderr('genui-audit: --html and --attest-out must write to different paths\n');
    return 1;
  }
  if (files.length > 1) {
    io.stderr(`genui-audit: expected exactly one spec file, got ${files.length}\n`);
    return 1;
  }
  const file = files[0]!;
  const outputInputCollisions: Array<
    readonly [string, string | undefined, string | undefined, string]
  > = [
    ['--html', htmlPath, file, 'the input spec file'],
    ['--html', htmlPath, attestKeyPath, 'the signing key file'],
    ['--html', htmlPath, policyFilePath, 'the policy file'],
    ['--attest-out', attestOutPath, file, 'the input spec file'],
    ['--attest-out', attestOutPath, attestKeyPath, 'the signing key file'],
    ['--attest-out', attestOutPath, policyFilePath, 'the policy file'],
  ];
  for (const [option, outputPath, inputPath, label] of outputInputCollisions) {
    if (outputPath !== undefined && inputPath !== undefined && sameFilePath(outputPath, inputPath)) {
      io.stderr(`genui-audit: ${option} must not overwrite ${label}\n`);
      return 1;
    }
  }
  let raw: string;
  try {
    const tooLarge = inputSizeError(io, file, 'input file');
    if (tooLarge !== undefined) {
      io.stderr(`genui-audit: ${tooLarge}\n`);
      return 1;
    }
    raw = io.read(file);
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`genui-audit: cannot read file "${safeText(file)}"${detail}\n`);
    return 1;
  }
  const run = runAudit(raw, policy !== undefined ? { policy, policyMeta } : {});
  const report = run.report;
  const code = auditExitCode(report);
  if (attestKeyPath !== undefined && attestOutPath !== undefined) {
    let privateKeyPem: string;
    try {
      const tooLarge = inputSizeError(io, attestKeyPath, 'signing key');
      if (tooLarge !== undefined) {
        io.stderr(`genui-audit: ${tooLarge}\n`);
        return 1;
      }
      privateKeyPem = io.read(attestKeyPath);
    } catch (error) {
      const detail = errorDetail(error);
      io.stderr(`genui-audit: cannot read signing key "${safeText(attestKeyPath)}"${detail}\n`);
      return 1;
    }
    let bundle: AuditAttestationBundle | undefined;
    try {
      bundle = buildAuditBundle(run, {
        gateVersion: version,
        privateKeyPem,
        ...(policyMeta !== undefined ? { policyHash: policyMeta.policyHash } : {}),
      });
    } catch (error) {
      const detail = errorDetail(error);
      if (error instanceof AuditBundleUnavailableError) {
        // Keep emitting the blocked audit report; a partial bundle is never written.
        io.stderr(`genui-audit: cannot create attestation bundle${detail}\n`);
      } else {
        io.stderr(`genui-audit: cannot sign with key "${safeText(attestKeyPath)}"${detail}\n`);
        return 1;
      }
    }
    if (bundle !== undefined) {
      try {
        io.write(attestOutPath, `${JSON.stringify(bundle, null, 2)}\n`);
      } catch (error) {
        const detail = errorDetail(error);
        io.stderr(`genui-audit: cannot write attestation bundle to "${safeText(attestOutPath)}"${detail}\n`);
        return 1;
      }
    }
  }
  if (htmlPath !== undefined) {
    try {
      io.write(htmlPath, renderHtml(report));
    } catch (error) {
      const detail = errorDetail(error);
      io.stderr(`genui-audit: cannot write HTML report to "${safeText(htmlPath)}"${detail}\n`);
      return 1;
    }
  }
  io.stdout(
    github ? renderGithub(report, file) : json ? renderJson(report) : renderText(report),
  );
  return code;
}

/**
 * `genui-audit keygen [dir]`: fresh ed25519 key pair for signing/verifying
 * attestations. Refuses to overwrite existing key files — a signing key must
 * never be silently clobbered.
 */
function runKeygen(argv: string[], io: CliIo): number {
  let dir = '.';
  let dirSet = false;
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      io.stdout(KEYGEN_USAGE);
      return 0;
    }
    if (arg.startsWith('-')) {
      io.stderr(`genui-audit keygen: unknown option "${safeText(arg)}"\n\n${KEYGEN_USAGE}`);
      return 1;
    }
    if (arg.trim() === '') {
      io.stderr(`genui-audit keygen: directory must be a non-empty path\n\n${KEYGEN_USAGE}`);
      return 1;
    }
    if (dirSet) {
      io.stderr(`genui-audit keygen: expected at most one directory\n\n${KEYGEN_USAGE}`);
      return 1;
    }
    dir = arg;
    dirSet = true;
  }
  const signingPath = join(dir, 'genui-signing.pem');
  const verifyingPath = join(dir, 'genui-verifying.pem');
  let signingExists = false;
  let verifyingExists = false;
  try {
    signingExists = io.exists?.(signingPath) === true;
    verifyingExists = io.exists?.(verifyingPath) === true;
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`genui-audit keygen: cannot inspect key files in "${safeText(dir)}"${detail}\n`);
    return 1;
  }
  if (signingExists) {
    io.stderr(`genui-audit keygen: "${safeText(signingPath)}" already exists - refusing to overwrite a signing key\n`);
    return 1;
  }
  if (verifyingExists) {
    io.stderr(`genui-audit keygen: "${safeText(verifyingPath)}" already exists - refusing to overwrite a verifying key\n`);
    return 1;
  }
  if (io.writeExclusive === undefined) {
    io.stderr('genui-audit keygen: exclusive file creation is not supported by this CLI I/O adapter\n');
    return 1;
  }
  const pair = generateAttestationKeyPair();
  let signingWritten = false;
  try {
    // The signing key is the capability itself: create it owner-only (0600)
    // instead of inheriting the process umask (typically 0644, world-readable).
    // Exclusive creation closes the existence-check/write race and protects a
    // key that another process creates after the probes above.
    io.writeExclusive(signingPath, pair.privateKeyPem, 0o600);
    signingWritten = true;
    io.writeExclusive(verifyingPath, pair.publicKeyPem);
  } catch (error) {
    if (signingWritten && io.exists !== undefined && io.remove !== undefined) {
      try {
        io.remove(signingPath);
      } catch {
        // Preserve the original write error; the stale signing key is reported below.
      }
    }
    const detail = errorDetail(error);
    io.stderr(`genui-audit keygen: cannot write key files into "${safeText(dir)}"${detail}\n`);
    return 1;
  }
  io.stdout(`wrote signing key: ${safeText(signingPath)} (the signing capability - keep it secret)\n`);
  io.stdout(`wrote verifying key: ${safeText(verifyingPath)} (distribute to consumers)\n`);
  io.stdout(`verifying key fingerprint: sha256:${sha256Hex(pair.publicKeyPem)}\n`);
  return 0;
}

/** PIT-008 control-character strip for input-derived strings printed to the terminal. */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Sanitized `: <message>` suffix for caller-facing errors (PIT-008 newline/control stripping). */
function errorDetail(error: unknown): string {
  let isError = false;
  try {
    isError = error instanceof Error;
  } catch {
    return '';
  }
  if (!isError) return '';
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(error as object, 'message');
  } catch {
    return '';
  }
  if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') return '';
  return `: ${safeText(descriptor.value)}`;
}

/**
 * PIT-008 choke point for whole terminal messages: strip all C0/C1/DEL but
 * keep only line feeds for layout. Dynamic fields must be safeText-wrapped
 * before interpolation so embedded newlines cannot forge lines.
 */
function safeTerminalOutput(value: string): string {
  return value.replace(/[\x00-\x09\x0B-\x1F\x7F-\x9F]/g, '');
}

/** Map a failed bundle check to the verify exit code: policy-required is a caller fix (1), the rest are verification failures (2). */
function verifyExitCode(check: AuditBundleCheck): number {
  return !check.ok && check.reason === 'policy-required' ? 1 : 2;
}

/**
 * `genui-audit verify <bundle.json> --key <pem> [--spec <file>] [--policy <pack>]`:
 * verify a signed attestation bundle. Untrusted artifacts fail in-band with
 * exit 2; only caller-side problems (missing flags, unreadable files,
 * unparseable key) exit 1.
 */
function runVerify(argv: string[], io: CliIo): number {
  let keyPath: string | undefined;
  let specPath: string | undefined;
  let policy: PolicyEvaluator | undefined;
  let policyMeta: PolicyMeta | undefined;
  const seenValueOptions = new Set<string>();
  const files: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--key' || arg === '--spec' || arg === '--policy') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit verify: ${safeText(arg)} requires a value\n\n${VERIFY_USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit verify: duplicate option "${safeText(arg)}"\n\n${VERIFY_USAGE}`);
        return 1;
      }
      i += 1;
      if (arg === '--key') {
        keyPath = value;
      } else if (arg === '--spec') {
        specPath = value;
      } else {
        const loaded = loadPolicy(value, io);
        if (!loaded.ok) {
          io.stderr(`genui-audit: ${safeText(loaded.error)}\n`);
          return 1;
        }
        policy = loaded.policy;
        policyMeta = loaded.meta;
      }
    } else if (arg === '--help' || arg === '-h') {
      io.stdout(VERIFY_USAGE);
      return 0;
    } else if (arg.startsWith('-')) {
      io.stderr(`genui-audit verify: unknown option "${safeText(arg)}"\n\n${VERIFY_USAGE}`);
      return 1;
    } else {
      files.push(arg);
    }
  }
  if (keyPath === undefined) {
    io.stderr(VERIFY_USAGE);
    return 1;
  }
  if (files.length !== 1) {
    io.stderr(`genui-audit verify: expected exactly one bundle file, got ${files.length}\n\n${VERIFY_USAGE}`);
    return 1;
  }
  const bundlePath = files[0]!;
  let publicKeyPem: string;
  try {
    const tooLarge = inputSizeError(io, keyPath, 'public key');
    if (tooLarge !== undefined) {
      io.stderr(`genui-audit verify: ${tooLarge}\n`);
      return 1;
    }
    publicKeyPem = io.read(keyPath);
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`genui-audit verify: cannot read public key "${safeText(keyPath)}"${detail}\n`);
    return 1;
  }
  let bundleText: string;
  try {
    const tooLarge = inputSizeError(io, bundlePath, 'bundle');
    if (tooLarge !== undefined) {
      io.stderr(`genui-audit verify: ${tooLarge}\n`);
      return 1;
    }
    bundleText = io.read(bundlePath);
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`genui-audit verify: cannot read bundle "${safeText(bundlePath)}"${detail}\n`);
    return 1;
  }
  let parsedBundle: unknown;
  try {
    parsedBundle = JSON.parse(stripBom(bundleText));
  } catch {
    io.stderr('genui-audit: verification failed: bundle is not valid JSON\n');
    return 2;
  }
  let rawSpec: string | undefined;
  if (specPath !== undefined) {
    try {
      const tooLarge = inputSizeError(io, specPath, 'spec file');
      if (tooLarge !== undefined) {
        io.stderr(`genui-audit verify: ${tooLarge}\n`);
        return 1;
      }
      rawSpec = io.read(specPath);
    } catch (error) {
      const detail = errorDetail(error);
      io.stderr(`genui-audit verify: cannot read spec "${safeText(specPath)}"${detail}\n`);
      return 1;
    }
  }
  let check: AuditBundleCheck;
  try {
    check = verifyAuditBundle(parsedBundle, {
      publicKeyPem,
      ...(rawSpec !== undefined ? { rawSpec } : {}),
      ...(policy !== undefined ? { policy } : {}),
      ...(policyMeta !== undefined ? { policyMeta } : {}),
    });
  } catch (error) {
    // verifyAttestation/verifyAuditBundle throw RangeError only for an
    // unparseable public key — a caller-side problem, not an artifact problem.
    const detail = errorDetail(error);
    io.stderr(`genui-audit verify: cannot use public key "${safeText(keyPath)}"${detail}\n`);
    return 1;
  }
  if (!check.ok) {
    io.stderr(`genui-audit: verification failed: ${safeText(check.message)}\n`);
    return verifyExitCode(check);
  }
  io.stdout(`verified ${check.verifiedCount} attestation(s) (ed25519, gate ${safeText(check.gateVersion)})\n`);
  if (check.inputSha256 !== null && check.verdictChecked) {
    io.stdout(`input: matches the spec (sha256 ${check.inputSha256})\n`);
    io.stdout('verdicts: reproducible against the current gate\n');
  } else {
    io.stdout('input binding not checked (pass --spec <file> to check it)\n');
  }
  return 0;
}

const LEDGER_USAGE = `Usage: genui-audit ledger <ledger.json> [--key <public-key.pem> --anchor <anchor.json>]
                                     [--sign <private-key.pem> --anchor-out <file>]

Forensic inspection of a hash-chained event ledger exported by a
GenUI-Gate session (@genui/session ProposalSession.forensicLedger()):
entry shape, sha256 chain integrity (per-entry hash, prevHash links),
tip hash and per-kind counts.

Options:
   --key <file>    SPKI public key PEM the anchor signature must verify
                   against (required with --anchor)
   --anchor <file> Ledger anchor JSON (produced by --anchor-out); verified
                   against the inspected ledger's tip and entry count
   --sign <file>   PKCS8 private key PEM; write an ed25519 anchor over the
                   intact ledger's tip (required with --anchor-out)
   --anchor-out <file>
                   Output path for the anchor written by --sign

--anchor (verify an existing anchor) and --sign (produce a new one) are
mutually exclusive.

Exit codes: 0 ledger intact (and anchor verified or written), 1 usage or
file I/O error, 2 ledger or anchor verification failed.
`;

function readRequiredFile(io: CliIo, label: string, path: string, _usage: string): { ok: true; text: string } | { ok: false; code: number } {
  try {
    const tooLarge = inputSizeError(io, path, label);
    if (tooLarge !== undefined) {
      io.stderr(`genui-audit ledger: ${tooLarge}\n`);
      return { ok: false, code: 1 };
    }
    return { ok: true, text: io.read(path) };
  } catch (error) {
    const detail = errorDetail(error);
    io.stderr(`genui-audit ledger: cannot read ${safeText(label)} "${safeText(path)}"${detail}\n`);
    return { ok: false, code: 1 };
  }
}

/**
 * `genui-audit ledger <ledger.json>`: offline forensic inspection of a
 * session's hash-chained event ledger, with optional ed25519 tip anchoring
 * (--sign/--anchor-out) or anchor verification (--key/--anchor). Untrusted
 * artifacts (bad JSON, broken chain, failed anchor) fail in-band with exit
 * 2; caller-side problems (flags, unreadable files, unparseable keys) exit 1.
 */
function runLedger(argv: string[], io: CliIo, version: string): number {
  let keyPath: string | undefined;
  let anchorPath: string | undefined;
  let signKeyPath: string | undefined;
  let anchorOutPath: string | undefined;
  const seenValueOptions = new Set<string>();
  const files: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--key' || arg === '--anchor' || arg === '--sign' || arg === '--anchor-out') {
      const value = optionValue(argv, i);
      if (value === undefined) {
        io.stderr(`genui-audit ledger: ${safeText(arg)} requires a value\n\n${LEDGER_USAGE}`);
        return 1;
      }
      if (!claimOption(seenValueOptions, arg)) {
        io.stderr(`genui-audit ledger: duplicate option "${safeText(arg)}"\n\n${LEDGER_USAGE}`);
        return 1;
      }
      i += 1;
      if (arg === '--key') keyPath = value;
      else if (arg === '--anchor') anchorPath = value;
      else if (arg === '--sign') signKeyPath = value;
      else anchorOutPath = value;
    } else if (arg === '--help' || arg === '-h') {
      io.stdout(LEDGER_USAGE);
      return 0;
    } else if (arg.startsWith('-')) {
      io.stderr(`genui-audit ledger: unknown option "${safeText(arg)}"\n\n${LEDGER_USAGE}`);
      return 1;
    } else {
      files.push(arg);
    }
  }
  if (files.length !== 1) {
    io.stderr(`genui-audit ledger: expected exactly one ledger file, got ${files.length}\n\n${LEDGER_USAGE}`);
    return 1;
  }
  if ((keyPath !== undefined) !== (anchorPath !== undefined)) {
    io.stderr('genui-audit ledger: --key and --anchor must be used together\n');
    return 1;
  }
  if ((signKeyPath !== undefined) !== (anchorOutPath !== undefined)) {
    io.stderr('genui-audit ledger: --sign and --anchor-out must be used together\n');
    return 1;
  }
  if (keyPath !== undefined && signKeyPath !== undefined) {
    io.stderr('genui-audit ledger: --anchor (verify) and --sign (produce) are mutually exclusive\n');
    return 1;
  }
  const ledgerPath = files[0]!;
  if (anchorOutPath !== undefined) {
    if (sameFilePath(anchorOutPath, ledgerPath)) {
      io.stderr('genui-audit ledger: --anchor-out must not overwrite the ledger file\n');
      return 1;
    }
    if (signKeyPath !== undefined && sameFilePath(anchorOutPath, signKeyPath)) {
      io.stderr('genui-audit ledger: --anchor-out must not overwrite the signing key file\n');
      return 1;
    }
  }
  const ledgerRead = readRequiredFile(io, 'ledger', ledgerPath, LEDGER_USAGE);
  if (!ledgerRead.ok) return ledgerRead.code;
  let parsedLedger: unknown;
  try {
    parsedLedger = JSON.parse(stripBom(ledgerRead.text));
  } catch {
    io.stderr('genui-audit ledger: verification failed: ledger is not valid JSON\n');
    return 2;
  }
  const inspection = inspectLedger(parsedLedger);
  if (inspection.status === 'shape-error') {
    io.stderr(`genui-audit ledger: verification failed: ${safeText(inspection.message)}\n`);
    return 2;
  }
  if (inspection.status === 'chain-broken') {
    io.stderr(
      `genui-audit ledger: verification failed: hash chain broken at entry ${inspection.firstBrokenIndex} (${inspection.entryCount} entries)\n`,
    );
    return 2;
  }
  if (inspection.entryCount === 0) {
    io.stdout('ledger intact: 0 entries (empty chain)\n');
  } else {
    io.stdout(
      `ledger intact: ${inspection.entryCount} ${inspection.entryCount === 1 ? 'entry' : 'entries'}, tip ${inspection.tipHash}\n`,
    );
  }
  // kind 来自不可信账本（tx inspectLedger 只要求非空字符串）——进终端前按 PIT-008 剥控制符
  const kindList = Object.entries(inspection.kindCounts)
    .map(([kind, count]) => `${safeText(kind)} ${count}`)
    .join(', ');
  if (kindList !== '') {
    io.stdout(`kinds: ${kindList}\n`);
  }
  if (signKeyPath !== undefined && anchorOutPath !== undefined) {
    const keyRead = readRequiredFile(io, 'signing key', signKeyPath, LEDGER_USAGE);
    if (!keyRead.ok) return keyRead.code;
    let signedAnchor: LedgerAnchor;
    try {
      signedAnchor = signLedgerAnchor(inspection.tipHash, inspection.entryCount, {
        gateVersion: version,
        privateKeyPem: keyRead.text,
      });
    } catch (error) {
      // signLedgerAnchor throws RangeError only for an unparseable signing
      // key — a caller-side problem, not an artifact problem.
      const detail = errorDetail(error);
      io.stderr(`genui-audit ledger: cannot sign with key "${safeText(signKeyPath)}"${detail}\n`);
      return 1;
    }
    try {
      io.write(anchorOutPath, `${JSON.stringify(signedAnchor, null, 2)}\n`);
    } catch (error) {
      const detail = errorDetail(error);
      io.stderr(`genui-audit ledger: cannot write anchor to "${safeText(anchorOutPath)}"${detail}\n`);
      return 1;
    }
    io.stdout(`anchor written to "${safeText(anchorOutPath)}": ${inspection.entryCount} ${inspection.entryCount === 1 ? 'entry' : 'entries'}, gate ${safeText(version)} (ed25519)\n`);
    return 0;
  }
  if (keyPath !== undefined && anchorPath !== undefined) {
    const keyRead = readRequiredFile(io, 'public key', keyPath, LEDGER_USAGE);
    if (!keyRead.ok) return keyRead.code;
    const anchorRead = readRequiredFile(io, 'anchor', anchorPath, LEDGER_USAGE);
    if (!anchorRead.ok) return anchorRead.code;
    let parsedAnchor: unknown;
    try {
      parsedAnchor = JSON.parse(stripBom(anchorRead.text));
    } catch {
      io.stderr('genui-audit ledger: verification failed: anchor is not valid JSON\n');
      return 2;
    }
    let check: LedgerAnchorCheck;
    try {
      check = verifyLedgerAnchor(parsedAnchor, keyRead.text, {
        tipHash: inspection.tipHash,
        entryCount: inspection.entryCount,
      });
    } catch (error) {
      // verifyLedgerAnchor throws RangeError only for an unparseable public
      // key — a caller-side problem, not an artifact problem.
      const detail = errorDetail(error);
      io.stderr(`genui-audit ledger: cannot use public key "${safeText(keyPath)}"${detail}\n`);
      return 1;
    }
    if (!check.ok) {
      io.stderr(`genui-audit ledger: verification failed: ${safeText(check.message)}\n`);
      return 2;
    }
    io.stdout(
      `anchor verified: ${check.anchor.entryCount} ${check.anchor.entryCount === 1 ? 'entry' : 'entries'}, gate ${safeText(check.anchor.gateVersion)} (ed25519)\n`,
    );
  }
  return 0;
}

