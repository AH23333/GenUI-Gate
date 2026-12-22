import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * GANP v0.1 machine-readable surface consistency (docs/ganp/messages.json).
 *
 * The standard itself is data ("every message is data", GANP §1.2): this suite
 * is the schema drift test of GANP-V2 — it validates the internal consistency
 * of the published surface and its cross-consistency with the prose spec
 * (GANP-v0.1.md) on every run, so the two cannot drift apart silently.
 */

const here = dirname(fileURLToPath(import.meta.url));
const surfacePath = join(here, '..', '..', '..', 'docs', 'ganp', 'messages.json');
const specPath = join(here, '..', '..', '..', 'docs', 'ganp', 'GANP-v0.1.md');

interface SurfaceField {
  readonly type: string;
  readonly required: boolean;
}

interface SurfaceMessage {
  readonly id: string;
  readonly phase: string;
  readonly level: string;
  readonly mcpTool: string;
  readonly request: Record<string, SurfaceField>;
  readonly result: Record<string, SurfaceField>;
  readonly errors: readonly string[];
}

interface SurfaceRequirement {
  readonly id: string;
  readonly level: string;
  readonly category: string;
  readonly verification: string;
}

interface Surface {
  readonly standard: string;
  readonly version: string;
  readonly status: string;
  readonly levels: readonly string[];
  readonly phases: readonly string[];
  readonly closedSets: {
    readonly verdictActions: readonly string[];
    readonly severities: readonly string[];
    readonly verifyReasons: readonly string[];
    readonly ledgerStatuses: readonly string[];
  };
  readonly protocolErrorCodes: readonly string[];
  readonly messages: readonly SurfaceMessage[];
  readonly requirements: readonly SurfaceRequirement[];
}

const surface = JSON.parse(readFileSync(surfacePath, 'utf8')) as Surface;
const specText = readFileSync(specPath, 'utf8');

function unique(values: readonly string[]): readonly string[] {
  return Array.from(new Set(values));
}

function messageById(id: string): SurfaceMessage {
  const found = surface.messages.find((message) => message.id === id);
  if (found === undefined) throw new Error(`surface is missing message "${id}"`);
  return found;
}

function requiredFields(fields: Record<string, SurfaceField>): readonly string[] {
  return Object.keys(fields).filter((name) => fields[name]?.required === true);
}

describe('GANP v0.1 machine-readable surface', () => {
  it('publishes the standard identity and level/phase vocabulary', () => {
    expect(surface.standard).toBe('GANP');
    expect(surface.version).toBe('0.1');
    expect(surface.status).toBe('draft');
    expect(surface.levels).toEqual(['A', 'B', 'C']);
    expect(surface.phases).toEqual(['hello', 'catalog', 'audit', 'prove']);
  });

  it('locks the verdict vocabulary to the gate closed set (GANP-V1)', () => {
    expect(surface.closedSets.verdictActions).toEqual([
      'pass',
      'transform',
      'requireApproval',
      'block',
    ]);
  });

  it('locks the severity vocabulary to the gate closed set', () => {
    expect(surface.closedSets.severities).toEqual(['info', 'warn', 'error', 'critical']);
  });

  it('locks the verify reason codes to the attest closed set (GANP-V2)', () => {
    expect(surface.closedSets.verifyReasons).toEqual([
      'bad-format',
      'bad-signature',
      'input-mismatch',
      'missing-surface',
      'extra-attestation',
      'verdict-mismatch',
      'policy-required',
      'policy-mismatch',
    ]);
  });

  it('locks the ledger statuses to the tx inspection closed set', () => {
    expect(surface.closedSets.ledgerStatuses).toEqual([
      'ok',
      'parse-error',
      'shape-error',
      'chain-broken',
    ]);
  });

  it('publishes the five v0.1 messages with unique ids', () => {
    expect(surface.messages.map((message) => message.id)).toEqual([
      'hello',
      'catalog',
      'audit',
      'verify',
      'ledger',
    ]);
    expect(unique(surface.messages.map((message) => message.id))).toHaveLength(5);
  });

  it('keeps every message structurally valid and within the vocabularies', () => {
    for (const message of surface.messages) {
      expect(surface.phases).toContain(message.phase);
      expect(surface.levels).toContain(message.level);
      expect(typeof message.mcpTool).toBe('string');
      expect(message.mcpTool.length).toBeGreaterThan(0);
      expect(unique(message.errors)).toEqual(message.errors);
      for (const code of message.errors) {
        expect(surface.protocolErrorCodes).toContain(code);
      }
    }
  });

  it('declares hello as the level-A capability and limit exchange', () => {
    const hello = messageById('hello');
    expect(hello.level).toBe('A');
    expect(hello.phase).toBe('hello');
    expect(hello.mcpTool).toBe('genui_hello');
    expect(requiredFields(hello.request)).toEqual(['protocolVersions']);
    expect(requiredFields(hello.result)).toEqual([
      'protocolVersion',
      'gate',
      'capabilities',
      'limits',
    ]);
    expect(hello.errors).toEqual(['unsupported-version', 'invalid-params']);
  });

  it('declares catalog as the level-B data catalog with a stable hash', () => {
    const catalog = messageById('catalog');
    expect(catalog.level).toBe('B');
    expect(catalog.phase).toBe('catalog');
    expect(catalog.mcpTool).toBe('genui_catalog');
    expect(Object.keys(catalog.request)).toHaveLength(0);
    expect(requiredFields(catalog.result)).toEqual(['catalogHash', 'components']);
    expect(catalog.errors).toEqual(['unsupported-capability', 'not-negotiated']);
  });

  it('binds audit to the existing MCP tool and pins the evidence hashes (GANP-E1)', () => {
    const audit = messageById('audit');
    expect(audit.mcpTool).toBe('audit_a2ui_spec');
    expect(audit.level).toBe('A');
    expect(audit.phase).toBe('audit');
    expect(requiredFields(audit.request)).toEqual(['spec']);
    expect(requiredFields(audit.result)).toEqual(['inputSha256', 'parseError', 'surfaces']);
    expect(audit.errors).toEqual(['oversize', 'unsupported-policy', 'not-negotiated', 'invalid-params']);
  });

  it('binds ledger to the existing MCP tool and requires the status field', () => {
    const ledger = messageById('ledger');
    expect(ledger.mcpTool).toBe('tx_ledger_inspect');
    expect(ledger.level).toBe('C');
    expect(ledger.phase).toBe('prove');
    expect(requiredFields(ledger.request)).toEqual(['entries']);
    expect(requiredFields(ledger.result)).toEqual(['status']);
    expect(ledger.errors).toEqual(['oversize', 'not-negotiated', 'invalid-params']);
  });

  it('declares verify as the level-C in-band proof check', () => {
    const verify = messageById('verify');
    expect(verify.mcpTool).toBe('genui_verify');
    expect(verify.level).toBe('C');
    expect(verify.phase).toBe('prove');
    expect(requiredFields(verify.request)).toEqual(['bundle', 'publicKey']);
    expect(requiredFields(verify.result)).toEqual(['ok']);
    expect(verify.errors).toEqual(['oversize', 'unsupported-policy', 'not-negotiated', 'invalid-params']);
  });

  it('publishes the stable requirement index with unique GANP ids', () => {
    expect(surface.requirements.length).toBe(14);
    const ids = surface.requirements.map((requirement) => requirement.id);
    expect(unique(ids)).toHaveLength(surface.requirements.length);
    for (const requirement of surface.requirements) {
      expect(requirement.id).toMatch(/^GANP-[A-Z]+\d+$/);
      expect(surface.levels).toContain(requirement.level);
      expect(requirement.category.length).toBeGreaterThan(0);
      expect(requirement.verification.length).toBeGreaterThan(0);
    }
  });

  it('cross-references the prose spec: every message and requirement id appears in GANP-v0.1.md', () => {
    for (const message of surface.messages) {
      expect(specText).toContain(message.id);
    }
    for (const requirement of surface.requirements) {
      expect(specText).toContain(requirement.id);
    }
    expect(specText).toContain('messages.json');
  });
});
