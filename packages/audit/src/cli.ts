import type { PolicyEvaluator } from '@genui/gate';
import {
  BASELINE_A11Y,
  BASELINE_DARKPATTERN,
  BASELINE_SECURITY,
  compilePolicy,
  evaluatePolicy,
  PolicyCompileError,
} from '@genui/policy';
import type { PolicyDocument } from '@genui/policy';
import { audit, auditExitCode } from './analyze';
import { renderGithub } from './github';
import { renderHtml } from './html';
import { renderJson, renderText } from './report';
import type { PolicyMeta } from './types';

export const MAX_INPUT_BYTES = 16 * 1024 * 1024;

/** Builtin policy packs addressable by name: `--policy security`. */
const BUILTIN_POLICIES: Record<string, PolicyDocument> = {
  a11y: BASELINE_A11Y,
  security: BASELINE_SECURITY,
  'dark-pattern': BASELINE_DARKPATTERN,
};

export const USAGE = `Usage: genui-audit [options] <spec-file>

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
  --help     Show this help and exit
  --version  Print the CLI version and exit

Exit codes:
  0  audit passed (no parse error, at least one surface record, no blocked live surface)
  1  usage or file I/O error
  2  audit blocked (parse error, no surfaces at all, or a blocked surface)

Inputs larger than ${MAX_INPUT_BYTES} bytes (16 MiB) are rejected with exit 1.
`;

export interface CliIo {
  size(path: string): number;
  read(path: string): string;
  write(path: string, text: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

type LoadedPolicy = { ok: true; policy: PolicyEvaluator; meta: PolicyMeta } | { ok: false; error: string };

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
      raw = io.read(value);
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : '';
      return { ok: false, error: `cannot read policy file "${value}"${detail}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: `policy file "${value}" is not valid JSON` };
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
      return { ok: false, error: `invalid policy document: ${error.message}` };
    }
    throw error;
  }
}

/** Pure CLI core: returns the process exit code, performs no I/O itself. */
export function runCli(argv: string[], io: CliIo, version: string): number {
  let json = false;
  let github = false;
  let htmlPath: string | undefined;
  let policy: PolicyEvaluator | undefined;
  let policyMeta: PolicyMeta | undefined;
  const files: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--github') {
      github = true;
    } else if (arg === '--html') {
      const value = argv[i + 1];
      if (value === undefined) {
        io.stderr(`genui-audit: --html requires a value (HTML report output path)\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      htmlPath = value;
    } else if (arg === '--help' || arg === '-h') {
      io.stdout(USAGE);
      return 0;
    } else if (arg === '--version') {
      io.stdout(`${version}\n`);
      return 0;
    } else if (arg === '--policy') {
      const value = argv[i + 1];
      if (value === undefined) {
        io.stderr(`genui-audit: --policy requires a value (builtin pack name or policy file path)\n\n${USAGE}`);
        return 1;
      }
      i += 1;
      const loaded = loadPolicy(value, io);
      if (!loaded.ok) {
        io.stderr(`genui-audit: ${loaded.error}\n`);
        return 1;
      }
      policy = loaded.policy;
      policyMeta = loaded.meta;
    } else if (arg.startsWith('--')) {
      io.stderr(`genui-audit: unknown option "${arg}"\n\n${USAGE}`);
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
  if (files.length > 1) {
    io.stderr(`genui-audit: expected exactly one spec file, got ${files.length}\n`);
    return 1;
  }
  const file = files[0]!;
  let raw: string;
  try {
    const bytes = io.size(file);
    if (bytes > MAX_INPUT_BYTES) {
      io.stderr(
        `genui-audit: input file "${file}" is ${bytes} bytes, exceeding the input limit of ${MAX_INPUT_BYTES} bytes\n`,
      );
      return 1;
    }
    raw = io.read(file);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    io.stderr(`genui-audit: cannot read file "${file}"${detail}\n`);
    return 1;
  }
  const report = audit(raw, policy !== undefined ? { policy, policyMeta } : {});
  const code = auditExitCode(report);
  if (htmlPath !== undefined) {
    try {
      io.write(htmlPath, renderHtml(report));
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : '';
      io.stderr(`genui-audit: cannot write HTML report to "${htmlPath}"${detail}\n`);
      return 1;
    }
  }
  io.stdout(
    github ? renderGithub(report, file) : json ? renderJson(report) : renderText(report),
  );
  return code;
}
