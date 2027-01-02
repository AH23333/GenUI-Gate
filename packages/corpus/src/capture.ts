import { audit } from '../../audit/src/analyze';
import type { AuditReport } from '../../audit/src/types';
import type { CorpusIo, CorpusRoots } from './load';

/**
 * Everything `captureSpecimen` needs to file a raw agent output as a
 * community specimen: the verbatim raw plus the provenance that the loader
 * will later require from the sidecar.
 */
export interface CaptureRequest {
  /** Raw agent output, verbatim (never reformatted; failures are corpus data too). */
  raw: string;
  /** Target file name inside the community root, e.g. "agent-x-run-7.json" (.json or .jsonl). */
  file: string;
  /** Optional single subdirectory of the community root; becomes the specimen group. */
  group?: string;
  /** Provenance: human-readable origin (agent/framework + what produced it). */
  name: string;
  /** Provenance: SPDX license id of the specimen content. */
  license: string;
  /** Provenance: upstream link when the origin is verifiable. */
  url?: string;
  /** Provenance: ISO 8601 capture date (YYYY-MM-DD). */
  capturedAt?: string;
}

/** Where a capture landed plus the structural audit of the captured raw. */
export interface CaptureResult {
  /** Io path of the written specimen file. */
  specimenPath: string;
  /** Io path of the written provenance sidecar. */
  sidecarPath: string;
  /** Corpus id the specimen will load under (same rule as the loader's slug). */
  id: string;
  /** Structural audit of the captured raw (no policy pack: the corpus documents, it does not gate). */
  report: AuditReport;
}

/** Loader seam plus exclusive creation: capture must never replace an existing specimen. */
export interface CaptureIo extends CorpusIo {
  /** Atomically create a new file, failing when the path already exists. */
  writeExclusive(path: string, content: string): void;
}

const FILE_RE = /^[a-z0-9][a-z0-9._-]*\.(json|jsonl)$/;
const GROUP_RE = /^[a-z0-9][a-z0-9-]*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CAPTURE_REQUEST_KEYS = ['raw', 'file', 'group', 'name', 'license', 'url', 'capturedAt'] as const;
const MISSING_OPTIONAL = Symbol('capture: missing optional field');

/** True only for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30, 2026-13-01, ...). */
export function isValidIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}

function assertPlainRequestPrototype(request: object): void {
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(request);
  } catch {
    throw new Error('capture: request must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('capture: request must be a plain object');
  }
}

/**
 * The corpus id a capture request will load under, without touching the
 * filesystem (same slug rule as the loader: path separators become dashes).
 */
export function captureSpecimenId(request: Pick<CaptureRequest, 'file' | 'group'>): string {
  if (request === null || typeof request !== 'object') {
    throw new Error('capture: request must be an object');
  }
  let requestIsArray = false;
  try {
    requestIsArray = Array.isArray(request);
  } catch {
    requestIsArray = false;
  }
  if (requestIsArray) throw new Error('capture: request must be an object');
  const file = readOwnDataField(request, 'file', false);
  if (typeof file !== 'string') {
    throw new Error('capture: file must be a string');
  }
  const groupField = readOwnDataField(request, 'group', true);
  if (groupField !== MISSING_OPTIONAL && groupField !== undefined && typeof groupField !== 'string') {
    throw new Error('capture: group must be a string');
  }
  // Checked after the descriptor reads so a revoked proxy still reports the
  // own-data-property error the request contract promises.
  let requestKeys: (string | symbol)[];
  try {
    requestKeys = Reflect.ownKeys(request);
  } catch {
    throw new Error('capture: request must be an object');
  }
  for (const key of requestKeys) {
    if (typeof key !== 'string' || !(CAPTURE_REQUEST_KEYS as readonly string[]).includes(key)) {
      throw new Error(`capture: request has unknown key "${String(key)}" (known: ${CAPTURE_REQUEST_KEYS.join(', ')})`);
    }
  }
  if (groupField === MISSING_OPTIONAL && requestKeys.includes('group')) {
    throw new Error('capture: request.group must be an own data property');
  }
  assertPlainRequestPrototype(request);
  const group = groupField === MISSING_OPTIONAL ? undefined : (groupField as string | undefined);
  if (!FILE_RE.test(file)) {
    throw new Error('capture: file must be a safe lowercase .json or .jsonl name');
  }
  if (file.endsWith('.meta.json')) {
    throw new Error('capture: file name must not end with .meta.json');
  }
  if (group !== undefined && !GROUP_RE.test(group)) {
    throw new Error('capture: group must be a safe lowercase directory segment');
  }
  const base = file.replace(/\.(json|jsonl)$/, '');
  return group === undefined ? base : `${group}-${base}`;
}

/**
 * Files a raw agent output as a community specimen: writes the raw verbatim
 * plus its canonical provenance sidecar under the community root. Fails loud
 * on a bad request (empty raw, unsafe file/group name, missing provenance)
 * and refuses to overwrite existing files. Does not check id collisions
 * against the loaded corpus — callers that care should preload and compare
 * with `captureSpecimenId`.
 */

function snapshotCaptureIo(io: CaptureIo): CaptureIo {
  if (io === null || typeof io !== 'object') {
    throw new RangeError('capture: io must be an object');
  }
  let ioIsArray = false;
  try {
    ioIsArray = Array.isArray(io);
  } catch {
    ioIsArray = false;
  }
  if (ioIsArray) throw new RangeError('capture: io must be an object');
  const readMethod = (key: 'read' | 'list' | 'exists' | 'writeExclusive'): (...args: unknown[]) => unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(io as object, key);
    } catch {
      throw new RangeError(`capture: io.${key} must be an own data function`);
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'function') {
      throw new RangeError(`capture: io.${key} must be an own data function`);
    }
    return descriptor.value as (...args: unknown[]) => unknown;
  };
  const read = readMethod('read');
  const list = readMethod('list');
  const exists = readMethod('exists');
  const writeExclusive = readMethod('writeExclusive');
  let ioProto: object | null;
  try {
    ioProto = Object.getPrototypeOf(io);
  } catch {
    throw new RangeError('capture: io must be an object');
  }
  if (ioProto !== Object.prototype && ioProto !== null) {
    throw new RangeError('capture: io must be a plain object');
  }
  return {
    read: (path: string) => read.call(io, path) as string,
    list: (dir: string) => list.call(io, dir) as string[],
    exists: (path: string) => exists.call(io, path) as boolean,
    writeExclusive: (path: string, content: string) => {
      writeExclusive.call(io, path, content);
    },
  };
}

function snapshotCaptureRoots(roots: CorpusRoots): CorpusRoots {
  if (roots === null || typeof roots !== 'object') {
    throw new RangeError('capture: roots must be an object');
  }
  let rootsIsArray = false;
  try {
    rootsIsArray = Array.isArray(roots);
  } catch {
    rootsIsArray = false;
  }
  if (rootsIsArray) throw new RangeError('capture: roots must be an object');
  const readRoot = (key: keyof CorpusRoots): string => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(roots as object, key);
    } catch {
      throw new RangeError(`capture: roots.${key} must be an own data string`);
    }
    if (descriptor === undefined || !('value' in descriptor) || typeof descriptor.value !== 'string') {
      throw new RangeError(`capture: roots.${key} must be an own data string`);
    }
    if (descriptor.value.trim() === '') {
      throw new RangeError(`capture: roots.${key} must be a non-empty string`);
    }
    return descriptor.value;
  };
  const officialRoot = readRoot('officialRoot');
  const communityRoot = readRoot('communityRoot');
  const officialDisplay = readRoot('officialDisplay');
  const communityDisplay = readRoot('communityDisplay');
  let rootsProto: object | null;
  try {
    rootsProto = Object.getPrototypeOf(roots);
  } catch {
    throw new RangeError('capture: roots must be an object');
  }
  if (rootsProto !== Object.prototype && rootsProto !== null) {
    throw new RangeError('capture: roots must be a plain object');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(roots as object);
  } catch {
    throw new RangeError('capture: roots must be an object');
  }
  for (const key of keys) {
    if (!['officialRoot', 'communityRoot', 'officialDisplay', 'communityDisplay'].includes(key as string)) {
      throw new RangeError(`capture: roots has unknown key "${String(key)}"`);
    }
  }
  return { officialRoot, communityRoot, officialDisplay, communityDisplay };
}

export function captureSpecimen(io: CaptureIo, roots: CorpusRoots, request: CaptureRequest): CaptureResult {
  const safeIo = snapshotCaptureIo(io);
  const safeRoots = snapshotCaptureRoots(roots);
  const safeRequest = snapshotCaptureRequest(request);
  validateCaptureRequest(safeRequest);
  const dir = safeRequest.group === undefined ? safeRoots.communityRoot : `${safeRoots.communityRoot}/${safeRequest.group}`;
  const specimenPath = `${dir}/${safeRequest.file}`;
  const sidecarPath = `${specimenPath}.meta.json`;
  if (safeIo.exists(specimenPath)) {
    throw new Error(`capture target already exists: ${specimenPath} (refusing to overwrite; pick another file name or group)`);
  }
  if (safeIo.exists(sidecarPath)) {
    throw new Error(`capture target already exists: ${sidecarPath} (refusing to overwrite)`);
  }
  // Sidecar first: if the specimen write then fails, the leftover sidecar is
// ignored by the loader (isSpecimenFile excludes *.meta.json) and the corpus
// still loads; the reverse order leaves a specimen without provenance, which
// breaks every corpus command until manual cleanup.
  safeIo.writeExclusive(sidecarPath, renderSidecar(safeRequest));
  safeIo.writeExclusive(specimenPath, safeRequest.raw);
  return {
    specimenPath,
    sidecarPath,
    id: captureSpecimenId(safeRequest),
    report: audit(safeRequest.raw),
  };
}

function readOwnDataField(
  request: object,
  key: keyof CaptureRequest,
  optional: boolean,
): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(request, key);
  } catch {
    throw new Error(`capture: request.${key} must be an own data property`);
  }
  if (descriptor === undefined) {
    if (optional) return MISSING_OPTIONAL;
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new Error(`capture: request.${key} must be an own data property`);
  }
  return descriptor.value;
}

/** Snapshot every request field once (own data descriptors only) before validation and writes. */
function snapshotCaptureRequest(request: CaptureRequest): CaptureRequest {
  if (request === null || typeof request !== 'object') {
    throw new Error('capture: request must be an object');
  }
  let requestIsArray = false;
  try {
    requestIsArray = Array.isArray(request);
  } catch {
    requestIsArray = false;
  }
  if (requestIsArray) throw new Error('capture: request must be an object');
  const raw = readOwnDataField(request, 'raw', false) as string;
  const file = readOwnDataField(request, 'file', false) as string;
  const group = readOwnDataField(request, 'group', true);
  const name = readOwnDataField(request, 'name', false) as string;
  const license = readOwnDataField(request, 'license', false) as string;
  const url = readOwnDataField(request, 'url', true);
  const capturedAt = readOwnDataField(request, 'capturedAt', true);
  // Checked after the descriptor reads so a revoked proxy still reports the
  // own-data-property error the request contract promises.
  let requestKeys: (string | symbol)[];
  try {
    requestKeys = Reflect.ownKeys(request);
  } catch {
    throw new Error('capture: request must be an object');
  }
  const knownRequestKeys = CAPTURE_REQUEST_KEYS;
  for (const key of requestKeys) {
    // A misspelled request key ("capturedat", "licence") used to be ignored:
    // the specimen was written without provenance the host believed it passed.
    if (
      typeof key !== 'string' ||
      !knownRequestKeys.includes(key as (typeof CAPTURE_REQUEST_KEYS)[number])
    ) {
      throw new Error(`capture: request has unknown key "${String(key)}" (known: ${knownRequestKeys.join(', ')})`);
    }
  }
  const optionalFields = { group, url, capturedAt };
  for (const field of ['group', 'url', 'capturedAt'] as const) {
    if (optionalFields[field] === MISSING_OPTIONAL && requestKeys.includes(field)) {
      throw new Error(`capture: request.${field} must be an own data property`);
    }
  }
  assertPlainRequestPrototype(request);
  const safeGroup = group === MISSING_OPTIONAL ? undefined : group;
  const safeUrl = url === MISSING_OPTIONAL ? undefined : url;
  const safeCapturedAt = capturedAt === MISSING_OPTIONAL ? undefined : capturedAt;
  return {
    raw,
    file,
    ...(safeGroup !== undefined ? { group: safeGroup as string } : {}),
    name,
    license,
    ...(safeUrl !== undefined ? { url: safeUrl as string } : {}),
    ...(safeCapturedAt !== undefined ? { capturedAt: safeCapturedAt as string } : {}),
  };
}

/**
 * Strict capture validation, mirroring the loader's sidecar discipline:
 * bad input fails loud here instead of producing a specimen the loader
 * would later reject (or worse, silently accept with lost provenance).
 */
function describeCaptureValue(value: unknown): string {
  if (typeof value === 'string') return `"${value}"`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `<${typeof value}>`;
}

function validateCaptureRequest(request: CaptureRequest): void {
  if (request === null || typeof request !== 'object') {
    throw new Error('capture: request must be an object');
  }
  if (typeof request.raw !== 'string') {
    throw new Error('capture: raw must be a string (verbatim agent output)');
  }
  if (request.raw === '') {
    throw new Error('capture: raw must not be empty (verbatim agent output; failures are corpus data too)');
  }
  if (request.raw.trim() === '') {
    throw new Error('capture: raw must not be whitespace-only');
  }
  if (typeof request.file !== 'string' || !FILE_RE.test(request.file)) {
    throw new Error(
      `capture: file name ${describeCaptureValue(request.file)} must match [a-z0-9][a-z0-9._-]*.(json|jsonl) ` +
        '(lowercase, no path separators; pick a safe name or pass --out)',
    );
  }
  if (request.file.endsWith('.meta.json')) {
    throw new Error('capture: file name must not end with .meta.json (that suffix is reserved for sidecars)');
  }
  if (request.group !== undefined && (typeof request.group !== 'string' || !GROUP_RE.test(request.group))) {
    throw new Error(
      `capture: group ${describeCaptureValue(request.group)} must match [a-z0-9][a-z0-9-]* (single lowercase directory segment)`,
    );
  }
  if (typeof request.name !== 'string' || request.name.trim() === '') {
    throw new Error('capture: --name must be a non-empty string (provenance is required)');
  }
  if (typeof request.license !== 'string' || request.license.trim() === '') {
    throw new Error('capture: --license must be a non-empty SPDX id (provenance is required)');
  }
  if (request.url !== undefined && (typeof request.url !== 'string' || request.url.trim() === '')) {
    throw new Error('capture: --url must be a non-empty string when present');
  }
  if (
    request.capturedAt !== undefined &&
    (typeof request.capturedAt !== 'string' || !isValidIsoDate(request.capturedAt))
  ) {
    throw new Error(`capture: --captured-at ${describeCaptureValue(request.capturedAt)} must be an ISO 8601 date (YYYY-MM-DD)`);
  }
}

/** Canonical sidecar bytes: known keys in documented order, 2-space indent, trailing newline. */
function renderSidecar(request: CaptureRequest): string {
  const sidecar: Record<string, string> = {};
  sidecar.name = request.name;
  if (request.url !== undefined) sidecar.url = request.url;
  sidecar.license = request.license;
  if (request.capturedAt !== undefined) sidecar.capturedAt = request.capturedAt;
  return `${JSON.stringify(sidecar, null, 2)}\n`;
}
