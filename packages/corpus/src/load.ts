import { audit } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import { isValidIsoDate } from './capture';
import { errorMessage } from './io-errors';
import type { CorpusSpecimen, SpecimenSource } from './types';

/**
 * Filesystem seam for the loader: real node:fs in main.ts, in-memory in tests.
 * All paths are io-relative strings; `list` returns POSIX paths relative to
 * the given directory, sorted, recursive.
 */
export interface CorpusIo {
  /** Read a file as utf8; throws when unreadable. */
  read(path: string): string;
  /** All files under dir (recursive), POSIX paths relative to dir, sorted. */
  list(dir: string): string[];
  /** Whether a file exists. */
  exists(path: string): boolean;
}

/** Where the two corpus roots live (io paths) and how they display in the manifest. */
export interface CorpusRoots {
  /** Io path of the official A2UI fixtures root (referenced in place, never copied). */
  officialRoot: string;
  /** Io path of the community specimens root. */
  communityRoot: string;
  /** Manifest display prefix for official files, e.g. "packages/adapter-a2ui/test/fixtures/official". */
  officialDisplay: string;
  /** Manifest display prefix for community files, e.g. "packages/corpus/corpus". */
  communityDisplay: string;
}

/** Shared provenance for every official specimen (ATTRIBUTION.md, Apache-2.0, verbatim). */
const OFFICIAL_SOURCE: SpecimenSource = {
  kind: 'a2ui-official',
  name: 'a2ui-project/a2ui',
  url: 'https://github.com/a2ui-project/a2ui',
  license: 'Apache-2.0',
};

const SPECIMEN_EXTENSIONS = ['.json', '.jsonl'] as const;
const SIDECAR_SUFFIX = '.meta.json';
const KNOWN_SIDECAR_KEYS = ['name', 'url', 'license', 'capturedAt'] as const;

function isSpecimenFile(name: string): boolean {
  if (name.endsWith(SIDECAR_SUFFIX)) return false;
  return SPECIMEN_EXTENSIONS.some((ext) => name.endsWith(ext));
}

function toSlug(relPath: string): string {
  const withoutExt = relPath.replace(/\.(json|jsonl)$/, '');
  return withoutExt.split('/').join('-');
}

function groupOf(relPath: string, fallback: string): string {
  const slash = relPath.indexOf('/');
  return slash === -1 ? fallback : relPath.slice(0, slash);
}

function titleOf(relPath: string): string {
  const base = relPath.split('/').pop() ?? relPath;
  return base.replace(/\.(json|jsonl)$/, '');
}

/**
 * Loads the whole corpus: official A2UI fixtures (referenced in place, per
 * ATTRIBUTION.md they must never be modified) plus community specimens that
 * each require a strict `<file>.meta.json` provenance sidecar. Fail-loud:
 * a missing/malformed sidecar or an id collision throws. Specimens are
 * returned sorted by id (deterministic).
 */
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

function snapshotPathList(raw: unknown, label: string): string[] {
  let isArray = false;
  try {
    isArray = Array.isArray(raw);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError(`${label} must be an array`);
  const length = readOwnDataField(raw, 'length', label);
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`${label}.length must be a non-negative safe integer`);
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(raw as object);
  } catch {
    throw new RangeError(`${label} is not readable`);
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError(`${label} must not carry extra properties`);
  }
  if (indexCount !== length) {
    throw new RangeError(`${label} must not be sparse`);
  }
  const paths: string[] = [];
  for (let index = 0; index < length; index += 1) {
    const value = readOwnDataField(raw, String(index), label);
    if (typeof value !== 'string') {
      throw new RangeError(`${label}[${index}] must be a string`);
    }
    const segments = value.split('/');
    if (
      value.length === 0 ||
      value.startsWith('/') ||
      value.includes('\\') ||
      value.includes('\0') ||
      segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      throw new RangeError(`${label}[${index}] must be a canonical POSIX relative path`);
    }
    paths.push(value);
  }
  return paths;
}

function assertRecord(value: unknown, label: string): asserts value is object {
  if (value === null || typeof value !== 'object') {
    throw new RangeError(`${label} must be an object with own data fields`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an object with own data fields`);
  }
  if (isArray) throw new RangeError(`${label} must be an object with own data fields`);
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`${label} must be an object with own data fields`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`${label} must be a plain object`);
  }
}

function snapshotLoaderIo(io: CorpusIo): CorpusIo {
  assertRecord(io, 'corpus io');
  const readFn = readOwnDataField(io, 'read', 'corpus io');
  const listFn = readOwnDataField(io, 'list', 'corpus io');
  const existsFn = readOwnDataField(io, 'exists', 'corpus io');
  if (typeof readFn !== 'function' || typeof listFn !== 'function' || typeof existsFn !== 'function') {
    throw new RangeError('corpus io methods must be own data functions');
  }
  return {
    read: (path: string) => (readFn as (this: CorpusIo, path: string) => string).call(io, path),
    list: (dir: string) => (listFn as (this: CorpusIo, dir: string) => string[]).call(io, dir),
    exists: (path: string) => (existsFn as (this: CorpusIo, path: string) => boolean).call(io, path),
  };
}

function snapshotLoaderRoots(roots: CorpusRoots): CorpusRoots {
  assertRecord(roots, 'corpus roots');
  const officialRoot = readOwnDataField(roots, 'officialRoot', 'corpus roots');
  const communityRoot = readOwnDataField(roots, 'communityRoot', 'corpus roots');
  const officialDisplay = readOwnDataField(roots, 'officialDisplay', 'corpus roots');
  const communityDisplay = readOwnDataField(roots, 'communityDisplay', 'corpus roots');
  if (
    typeof officialRoot !== 'string' ||
    typeof communityRoot !== 'string' ||
    typeof officialDisplay !== 'string' ||
    typeof communityDisplay !== 'string'
  ) {
    throw new RangeError('corpus roots fields must be own data strings');
  }
  for (const [field, value] of [
    ['officialRoot', officialRoot],
    ['communityRoot', communityRoot],
    ['officialDisplay', officialDisplay],
    ['communityDisplay', communityDisplay],
  ] as const) {
    if (value.trim() === '') {
      throw new RangeError(`corpus roots.${field} must be a non-empty string`);
    }
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(roots as object);
  } catch {
    throw new RangeError('corpus roots must be an object');
  }
  for (const key of keys) {
    if (!['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'].includes(key as string)) {
      throw new RangeError(`corpus roots has unknown key "${String(key)}"`);
    }
  }
  return { officialRoot, communityRoot, officialDisplay, communityDisplay };
}

export function loadCorpus(io: CorpusIo, roots: CorpusRoots): CorpusSpecimen[] {
  const safeIo = snapshotLoaderIo(io);
  const safeRoots = snapshotLoaderRoots(roots);
  io = safeIo;
  roots = safeRoots;
  const specimens: CorpusSpecimen[] = [];
  const ids = new Set<string>();

  const add = (specimen: CorpusSpecimen): void => {
    if (ids.has(specimen.id)) {
      throw new Error(`corpus specimen id collision: ${specimen.id} (${specimen.file})`);
    }
    ids.add(specimen.id);
    specimens.push(specimen);
  };

  const officialPaths = snapshotPathList(io.list(roots.officialRoot), 'corpus io.list(officialRoot)');
  for (const rel of officialPaths.filter(isSpecimenFile).sort()) {
    add(loadOfficial(io, roots, rel));
  }
  const communityPaths = snapshotPathList(io.list(roots.communityRoot), 'corpus io.list(communityRoot)');
  for (const rel of communityPaths.filter(isSpecimenFile).sort()) {
    add(loadCommunity(io, roots, rel));
  }
  specimens.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return specimens;
}

function loadOfficial(io: CorpusIo, roots: CorpusRoots, rel: string): CorpusSpecimen {
  const raw = io.read(`${roots.officialRoot}/${rel}`);
  const report: AuditReport = audit(raw);
  return {
    id: toSlug(rel),
    group: groupOf(rel, 'official'),
    file: `${roots.officialDisplay}/${rel}`,
    title: titleOf(rel),
    source: OFFICIAL_SOURCE,
    raw,
    report,
  };
}

function loadCommunity(io: CorpusIo, roots: CorpusRoots, rel: string): CorpusSpecimen {
  const sidecarRel = `${rel}${SIDECAR_SUFFIX}`;
  const sidecarPath = `${roots.communityRoot}/${sidecarRel}`;
  if (!io.exists(sidecarPath)) {
    throw new Error(
      `community specimen ${rel}: missing provenance sidecar ${sidecarRel} (see packages/corpus/corpus/README.md)`,
    );
  }
  let sidecarText: string;
  try {
    sidecarText = io.read(sidecarPath);
  } catch (error) {
    throw new Error(`community specimen ${rel}: cannot read sidecar ${sidecarRel} (${errorMessage(error)})`);
  }
  let sidecarValue: unknown;
  try {
    // Strip a leading UTF-8 BOM: editors on Windows often save JSON with one,
    // and the audit analysis / catalog lint / MCP line reader already tolerate it.
    sidecarValue = JSON.parse(sidecarText.startsWith('\uFEFF') ? sidecarText.slice(1) : sidecarText);
  } catch (error) {
    throw new Error(`community specimen ${rel}: sidecar ${sidecarRel} is not valid JSON (${errorMessage(error)})`);
  }
  const meta = parseSidecar(sidecarValue, rel);
  const raw = io.read(`${roots.communityRoot}/${rel}`);
  const report: AuditReport = audit(raw);
  return {
    id: toSlug(rel),
    group: groupOf(rel, 'community'),
    file: `${roots.communityDisplay}/${rel}`,
    title: titleOf(rel),
    source: {
      kind: 'community',
      name: meta.name,
      url: meta.url,
      license: meta.license,
      capturedAt: meta.capturedAt,
    },
    raw,
    report,
  };
}

interface SidecarMeta {
  name: string;
  url?: string;
  license: string;
  capturedAt?: string;
}

/**
 * Strict provenance sidecar validation: exactly the known keys, `name` and
 * `license` required non-empty, optional strings must be non-empty when
 * present. Unknown keys are rejected so typos fail loud instead of
 * silently dropping provenance.
 */
function parseSidecar(value: unknown, rel: string): SidecarMeta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`community specimen ${rel}: sidecar must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(KNOWN_SIDECAR_KEYS as readonly string[]).includes(key)) {
      throw new Error(`community specimen ${rel}: unknown sidecar key "${key}"`);
    }
  }
  const { name, url, license, capturedAt } = record;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(`community specimen ${rel}: sidecar "name" must be a non-empty string`);
  }
  if (typeof license !== 'string' || license.trim() === '') {
    throw new Error(`community specimen ${rel}: sidecar "license" must be a non-empty string (SPDX id)`);
  }
  if (url !== undefined && (typeof url !== 'string' || url.trim() === '')) {
    throw new Error(`community specimen ${rel}: sidecar "url" must be a non-empty string when present`);
  }
  if (capturedAt !== undefined && (typeof capturedAt !== 'string' || capturedAt.trim() === '')) {
    throw new Error(`community specimen ${rel}: sidecar "capturedAt" must be a non-empty string when present`);
  }
  if (capturedAt !== undefined && !isValidIsoDate(capturedAt)) {
    throw new Error(`community specimen ${rel}: sidecar "capturedAt" must be an ISO 8601 date (YYYY-MM-DD) when present`);
  }
  return { name, url, license, capturedAt };
}
