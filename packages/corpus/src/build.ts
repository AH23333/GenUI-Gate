import { createHash } from 'node:crypto';
import { auditExitCode } from '../../audit/src/analyze';
import { HTML_CSS, renderHtmlBody } from '../../audit/src/html';
import { snapshotAuditReport } from '../../audit/src/report';
import type { AuditReport } from '../../audit/src/types';
import type { CorpusManifest, CorpusManifestEntry, CorpusSpecimen, SiteFile } from './types';

/**
 * Corpus-specific additions to the audit report stylesheet: the specimen
 * table on the index page. Same discipline as HTML_CSS: ASCII-only, no
 * external URLs, deterministic.
 */
const CORPUS_CSS = `table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
th, td { text-align: left; padding: 0.3rem 0.5rem; border-bottom: 1px solid #8884; vertical-align: top; }
th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
td.pass { color: #1a7f37; font-weight: 600; }
td.fail { color: #cf222e; font-weight: 600; }
@media (prefers-color-scheme: dark) {
  td.pass { color: #2ea043; }
  td.fail { color: #f85149; }
}`;

/** Strips all C0/C1 control characters and DEL from input-derived strings (PIT-008 discipline). */
function safeText(value: string): string {
  return value.replace(/[\x00-\x1F\x7F-\x9F]/g, '');
}

/** Full HTML entity escaping for text-node content: & < > " '. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Combined pipeline for every input-derived string rendered into corpus pages. */
function esc(value: string): string {
  return escapeHtml(safeText(value));
}

interface SnapshotSpecimenSource {
  kind: CorpusSpecimen['source']['kind'];
  name: string;
  url?: string;
  license: string;
  capturedAt?: string;
}

interface SnapshotSpecimen {
  id: string;
  group: string;
  file: string;
  title: string;
  source: SnapshotSpecimenSource;
  report: AuditReport;
}

function readOwnField(value: unknown, key: string, label: string, optional = false): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined) {
    if (optional) return undefined;
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function readRequiredString(value: unknown, key: string, label: string): string {
  const field = readOwnField(value, key, label);
  if (typeof field !== 'string') throw new RangeError(`${label}.${key} must be a string`);
  if (field.trim() === '') throw new RangeError(`${label}.${key} must be a non-empty string`);
  return field;
}

function readOptionalString(
  value: unknown,
  key: string,
  label: string,
  listed: boolean,
): string | undefined {
  if (!listed) return undefined;
  const field = readOwnField(value, key, label);
  if (field === undefined) return undefined;
  if (typeof field !== 'string') throw new RangeError(`${label}.${key} must be a string`);
  if (field.trim() === '') throw new RangeError(`${label}.${key} must be a non-empty string`);
  return field;
}

const SOURCE_KINDS = ['a2ui-official', 'community'] as const;
const SOURCE_KEYS = ['kind', 'name', 'url', 'license', 'capturedAt'] as const;
const SPECIMEN_KEYS = ['id', 'group', 'file', 'title', 'source', 'raw', 'report'] as const;

function assertKnownKeys(
  value: unknown,
  allowed: readonly string[],
  label: string,
  allowHiddenToJSON = false,
): Set<string> {
  if (value === null || typeof value !== 'object') {
    throw new RangeError(`${label} must be an object`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an object`);
  }
  if (isArray) throw new RangeError(`${label} must be an object`);
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`${label} must be a readable object`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`${label} must be a plain object`);
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} must be a readable object`);
  }
  const listedKeys = new Set<string>();
  for (const key of keys) {
    // A hidden non-enumerable toJSON helper is allowed on the manifest itself
    // and must never be invoked; it is not part of the JSON shape. Check its
    // descriptor from the same ownKeys view instead of enumerating twice.
    if (allowHiddenToJSON && key === 'toJSON') {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value as object, key);
      } catch {
        throw new RangeError(`${label} must be a readable object`);
      }
      if (descriptor !== undefined && !descriptor.enumerable) continue;
    }
    // A misspelled key (licence vs license, capturedat vs capturedAt) must not
    // silently drop provenance from the published manifest. Symbol-keyed fields
    // are not JSON object keys either and must fail closed the same way.
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(`${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`);
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

function readSourceKind(value: unknown, label: string): CorpusSpecimen['source']['kind'] {
  if (typeof value !== 'string' || !(SOURCE_KINDS as readonly string[]).includes(value)) {
    throw new RangeError(`${label}.kind must be one of ${SOURCE_KINDS.join(', ')}`);
  }
  return value as CorpusSpecimen['source']['kind'];
}

function snapshotSpecimenSource(value: unknown, label: string): SnapshotSpecimenSource {
  const listedKeys = assertKnownKeys(value, SOURCE_KEYS, label);
  const url = readOptionalString(value, 'url', label, listedKeys.has('url'));
  const capturedAt = readOptionalString(value, 'capturedAt', label, listedKeys.has('capturedAt'));
  return {
    kind: readSourceKind(readOwnField(value, 'kind', label), label),
    name: readRequiredString(value, 'name', label),
    ...(url !== undefined ? { url } : {}),
    license: readRequiredString(value, 'license', label),
    ...(capturedAt !== undefined ? { capturedAt } : {}),
  };
}

function snapshotSpecimen(value: unknown, label: string): SnapshotSpecimen {
  const listedKeys = assertKnownKeys(value, SPECIMEN_KEYS, label);
  if (!listedKeys.has('raw')) {
    throw new RangeError(`${label}.raw must be an own data property`);
  }
  const raw = readOwnField(value, 'raw', label);
  if (typeof raw !== 'string') throw new RangeError(`${label}.raw must be a string`);
  if (raw.trim() === '') throw new RangeError(`${label}.raw must be a non-empty string`);
  const reportRaw = readOwnField(value, 'report', label);
  const report = snapshotAuditReport(reportRaw as AuditReport);
  const actualSha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  if (report.inputSha256 !== actualSha256) {
    throw new RangeError(`${label}.report.inputSha256 must match raw`);
  }
  const actualBytes = new TextEncoder().encode(raw).length;
  if (report.inputBytes !== actualBytes) {
    throw new RangeError(`${label}.report.inputBytes must match raw UTF-8 byte length`);
  }
  return {
    id: readRequiredString(value, 'id', label),
    group: readRequiredString(value, 'group', label),
    file: readRequiredString(value, 'file', label),
    title: readRequiredString(value, 'title', label),
    source: snapshotSpecimenSource(readOwnField(value, 'source', label), `${label}.source`),
    report,
  };
}

/**
 * Specimen ids become `specimens/<id>.html` site paths and manifest keys, so
 * they must be a single safe path segment: `../` or `/` in an id would write
 * outside the site directory, and duplicates would collapse two specimens
 * onto one page (and one manifest row).
 */
const SPECIMEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertDenseArrayIndexes(value: object, length: number, label: string): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new RangeError(`${label} keys are not readable`);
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
}

function snapshotSpecimens(specimens: readonly CorpusSpecimen[]): SnapshotSpecimen[] {
  let isArray = false;
  try {
    isArray = Array.isArray(specimens);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError('corpus specimens must be an array');
  const length = readOwnField(specimens, 'length', 'corpus specimens');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('corpus specimens.length must be a non-negative integer');
  }
  assertDenseArrayIndexes(specimens as object, length, 'corpus specimens');
  const snapshots: SnapshotSpecimen[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < length; index += 1) {
    const raw = readOwnField(specimens, String(index), 'corpus specimens');
    const snapshot = snapshotSpecimen(raw, `corpus specimens[${index}]`);
    if (!SPECIMEN_ID_RE.test(snapshot.id)) {
      throw new RangeError(
        `corpus specimens[${index}].id must be a single safe path segment ([A-Za-z0-9][A-Za-z0-9._-]*): ${JSON.stringify(snapshot.id)}`,
      );
    }
    if (seen.has(snapshot.id)) {
      throw new RangeError(`corpus specimens[${index}].id is a duplicate: ${JSON.stringify(snapshot.id)}`);
    }
    seen.add(snapshot.id);
    snapshots.push(snapshot);
  }
  return snapshots;
}

function manifestFromSnapshots(specimens: readonly SnapshotSpecimen[]): CorpusManifest {
  const entries = specimens.map(toEntry);
  return { version: 1, specimenCount: entries.length, specimens: entries };
}

/** Builds the corpus manifest (the committed, drift-checked index). */
export function buildManifest(specimens: readonly CorpusSpecimen[]): CorpusManifest {
  return manifestFromSnapshots(snapshotSpecimens(specimens));
}

function toEntry(specimen: SnapshotSpecimen): CorpusManifestEntry {
  const report = specimen.report;
  return {
    id: specimen.id,
    group: specimen.group,
    file: specimen.file,
    title: specimen.title,
    sourceKind: specimen.source.kind,
    sourceName: specimen.source.name,
    license: specimen.source.license,
    inputSha256: report.inputSha256,
    inputBytes: report.inputBytes,
    surfaceCount: report.surfaceCount,
    liveSurfaceCount: report.liveSurfaceCount,
    blockedSurfaceCount: report.blockedSurfaceCount,
    totalComponents: report.totalComponents,
    parseError: report.parseError,
    exitCode: auditExitCode(report),
  };
}

const MANIFEST_KEYS = ['version', 'specimenCount', 'specimens'] as const;

const MANIFEST_ENTRY_KEYS = [
  'id',
  'group',
  'file',
  'title',
  'sourceKind',
  'sourceName',
  'license',
  'inputSha256',
  'inputBytes',
  'surfaceCount',
  'liveSurfaceCount',
  'blockedSurfaceCount',
  'totalComponents',
  'parseError',
  'exitCode',
] as const;

const MANIFEST_STRING_KEYS = [
  'id',
  'group',
  'file',
  'title',
  'sourceName',
  'license',
  'inputSha256',
] as const;
const MANIFEST_COUNT_KEYS = [
  'inputBytes',
  'surfaceCount',
  'liveSurfaceCount',
  'blockedSurfaceCount',
  'totalComponents',
] as const;

function snapshotManifestEntry(value: unknown, label: string): CorpusManifestEntry {
  assertKnownKeys(value, MANIFEST_ENTRY_KEYS, label);
  const copy: Record<string, unknown> = {};
  for (const key of MANIFEST_ENTRY_KEYS) {
    copy[key] = readOwnField(value, key, label);
  }
  for (const key of MANIFEST_STRING_KEYS) {
    if (typeof copy[key] !== 'string') throw new RangeError(`${label}.${key} must be a string`);
    if (key !== 'id' && (copy[key] as string).trim() === '') {
      throw new RangeError(`${label}.${key} must be a non-empty string`);
    }
  }
  if (!/^[0-9a-f]{64}$/.test(copy.inputSha256 as string)) {
    throw new RangeError(`${label}.inputSha256 must be a 64-hex sha256 string`);
  }
  if (!SPECIMEN_ID_RE.test(copy.id as string)) {
    throw new RangeError(
      `${label}.id must be a single safe path segment ([A-Za-z0-9][A-Za-z0-9._-]*): ${JSON.stringify(copy.id)}`,
    );
  }
  readSourceKind(copy.sourceKind, label);
  for (const key of MANIFEST_COUNT_KEYS) {
    const field = copy[key];
    if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 0) {
      throw new RangeError(`${label}.${key} must be a non-negative integer`);
    }
  }
  if (typeof copy.parseError !== 'boolean') throw new RangeError(`${label}.parseError must be a boolean`);
  if (copy.exitCode !== 0 && copy.exitCode !== 2) {
    throw new RangeError(`${label}.exitCode must be 0 or 2`);
  }
  const surfaceCount = copy.surfaceCount as number;
  const liveSurfaceCount = copy.liveSurfaceCount as number;
  const blockedSurfaceCount = copy.blockedSurfaceCount as number;
  if (liveSurfaceCount > surfaceCount) {
    throw new RangeError(`${label}.liveSurfaceCount must not exceed surfaceCount`);
  }
  if (blockedSurfaceCount > liveSurfaceCount) {
    throw new RangeError(`${label}.blockedSurfaceCount must not exceed liveSurfaceCount`);
  }
  const expectedExitCode = copy.parseError || surfaceCount === 0 || blockedSurfaceCount > 0 ? 2 : 0;
  if (copy.exitCode !== expectedExitCode) {
    throw new RangeError(`${label}.exitCode must be ${expectedExitCode} for its summary counts`);
  }
  return copy as unknown as CorpusManifestEntry;
}

function snapshotManifest(manifest: CorpusManifest): CorpusManifest {
  assertKnownKeys(manifest, MANIFEST_KEYS, 'corpus manifest', true);
  const version = readOwnField(manifest, 'version', 'corpus manifest');
  if (version !== 1) throw new RangeError('corpus manifest.version must be 1');
  const specimenCount = readOwnField(manifest, 'specimenCount', 'corpus manifest');
  if (typeof specimenCount !== 'number' || !Number.isSafeInteger(specimenCount) || specimenCount < 0) {
    throw new RangeError('corpus manifest.specimenCount must be a non-negative integer');
  }
  const rawSpecimens = readOwnField(manifest, 'specimens', 'corpus manifest');
  let isArray = false;
  try {
    isArray = Array.isArray(rawSpecimens);
  } catch {
    isArray = false;
  }
  if (!isArray) throw new RangeError('corpus manifest.specimens must be an array');
  const length = readOwnField(rawSpecimens, 'length', 'corpus manifest.specimens');
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('corpus manifest.specimens.length must be a non-negative integer');
  }
  if (specimenCount !== length) {
    throw new RangeError('corpus manifest.specimenCount must equal specimens.length');
  }
  assertDenseArrayIndexes(rawSpecimens as object, length, 'corpus manifest.specimens');
  const specimens: CorpusManifestEntry[] = [];
  const seenIds = new Set<string>();
  for (let index = 0; index < length; index += 1) {
    const raw = readOwnField(rawSpecimens, String(index), 'corpus manifest.specimens');
    const entry = snapshotManifestEntry(raw, `corpus manifest.specimens[${index}]`);
    if (seenIds.has(entry.id)) {
      throw new RangeError(
        `corpus manifest.specimens[${index}].id is a duplicate: ${JSON.stringify(entry.id)}`,
      );
    }
    seenIds.add(entry.id);
    specimens.push(entry);
  }
  return { version: 1, specimenCount, specimens };
}

/** Stable JSON serialization of the manifest (two-space indent, trailing newline). */
export function renderManifestJson(manifest: CorpusManifest): string {
  return `${JSON.stringify(snapshotManifest(manifest), null, 2)}\n`;
}

/**
 * The complete corpus site: manifest.json + index.html + one self-contained
 * report page per specimen. Deterministic and byte-reproducible: no
 * timestamps, no random ids, no scripts, no external resources.
 */
export function buildSite(specimens: readonly CorpusSpecimen[]): SiteFile[] {
  const snapshots = snapshotSpecimens(specimens);
  const files: SiteFile[] = [];
  files.push({ path: 'manifest.json', content: renderManifestJson(manifestFromSnapshots(snapshots)) });
  files.push({ path: 'index.html', content: renderIndexHtml(snapshots) });
  for (const specimen of snapshots) {
    files.push({ path: `specimens/${specimen.id}.html`, content: renderSpecimenHtml(specimen) });
  }
  return files;
}

function renderIndexHtml(specimens: readonly SnapshotSpecimen[]): string {
  let surfaces = 0;
  let live = 0;
  let blocked = 0;
  let parseErrors = 0;
  let totalBytes = 0;
  for (const specimen of specimens) {
    const report = specimen.report;
    surfaces += report.surfaceCount;
    live += report.liveSurfaceCount;
    blocked += report.blockedSurfaceCount;
    if (report.parseError) parseErrors += 1;
    totalBytes += report.inputBytes;
  }
  const parts: string[] = [];
  parts.push('<!DOCTYPE html>');
  parts.push('<html lang="en">');
  parts.push('<head>');
  parts.push('<meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  parts.push('<title>GenUI Gate corpus</title>');
  parts.push(`<style>${HTML_CSS}${CORPUS_CSS}</style>`);
  parts.push('</head>');
  parts.push('<body>');
  parts.push('<main>');
  parts.push('<h1>GenUI Gate corpus</h1>');
  parts.push(
    '<p>Open corpus of real agent-generated UI specs (A2UI protocol). Every specimen is audited by the structural gate — parse + adapt + gate, no policy pack — and locked by a committed manifest (<code>packages/corpus/manifest.json</code>). Official specimens are referenced in place and never modified; community specimens carry provenance sidecars.</p>',
  );
  parts.push('<section>');
  parts.push('<h2>Summary</h2>');
  parts.push('<dl>');
  parts.push(`<dt>Specimens</dt><dd>${specimens.length}</dd>`);
  parts.push(`<dt>Surfaces</dt><dd>${surfaces} (${live} live, ${blocked} blocked)</dd>`);
  parts.push(`<dt>Parse errors</dt><dd>${parseErrors}</dd>`);
  parts.push(`<dt>Total input bytes</dt><dd>${totalBytes}</dd>`);
  parts.push('</dl>');
  parts.push('</section>');
  parts.push('<section>');
  parts.push('<h2>Specimens</h2>');
  parts.push('<table>');
  parts.push(
    '<tr><th>Specimen</th><th>Group</th><th>Source</th><th>License</th><th>Result</th><th class="num">Surfaces</th><th class="num">Components</th><th class="num">Bytes</th><th>sha256</th></tr>',
  );
  for (const specimen of specimens) {
    const report = specimen.report;
    const pass = auditExitCode(report) === 0;
    const sourceKind = esc(specimen.source.kind);
    const sourceName = esc(specimen.source.name);
    parts.push(
      `<tr><td><a href="specimens/${encodeURIComponent(specimen.id)}.html"><code>${esc(specimen.id)}</code></a></td>` +
        `<td>${esc(specimen.group)}</td>` +
        `<td>${sourceName} (${sourceKind})</td>` +
        `<td>${esc(specimen.source.license)}</td>` +
        `<td class="${pass ? 'pass' : 'fail'}">${pass ? 'PASS' : 'BLOCK'}</td>` +
        `<td class="num">${report.surfaceCount}</td>` +
        `<td class="num">${report.totalComponents}</td>` +
        `<td class="num">${report.inputBytes}</td>` +
        `<td><code>${esc(report.inputSha256.slice(0, 12))}</code></td></tr>`,
    );
  }
  parts.push('</table>');
  parts.push('</section>');
  parts.push(
    '<p class="footer">Generated by the GenUI Gate corpus build - deterministic output: zero scripts, zero external resources, zero network.</p>',
  );
  parts.push('</main>');
  parts.push('</body>');
  parts.push('</html>');
  return `${parts.join('\n')}\n`;
}

function renderSpecimenHtml(specimen: SnapshotSpecimen): string {
  const parts: string[] = [];
  parts.push('<!DOCTYPE html>');
  parts.push('<html lang="en">');
  parts.push('<head>');
  parts.push('<meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">');
  parts.push(`<title>GenUI Gate corpus - ${esc(specimen.id)}</title>`);
  parts.push(`<style>${HTML_CSS}${CORPUS_CSS}</style>`);
  parts.push('</head>');
  parts.push('<body>');
  parts.push('<p><a href="../index.html">&larr; Corpus index</a></p>');
  parts.push('<section>');
  parts.push(`<h1>Corpus specimen <code>${esc(specimen.id)}</code></h1>`);
  parts.push('<dl>');
  parts.push(`<dt>Group</dt><dd>${esc(specimen.group)}</dd>`);
  parts.push(`<dt>Source</dt><dd>${esc(specimen.source.name)} (${esc(specimen.source.kind)})</dd>`);
  parts.push(`<dt>License</dt><dd>${esc(specimen.source.license)}</dd>`);
  parts.push(`<dt>File</dt><dd><code>${esc(specimen.file)}</code></dd>`);
  if (specimen.source.url !== undefined) {
    parts.push(`<dt>Upstream</dt><dd>${esc(specimen.source.url)}</dd>`);
  }
  if (specimen.source.capturedAt !== undefined) {
    parts.push(`<dt>Captured</dt><dd>${esc(specimen.source.capturedAt)}</dd>`);
  }
  parts.push('</dl>');
  parts.push('</section>');
  parts.push(renderHtmlBody(specimen.report));
  parts.push('</body>');
  parts.push('</html>');
  return `${parts.join('\n')}\n`;
}
