import type { A2UIMessage, A2UIMessageKind, AdapterIssue } from './types';

const MESSAGE_KEYS: readonly A2UIMessageKind[] = [
  'createSurface',
  'updateComponents',
  'updateDataModel',
  'deleteSurface',
  'callRendererFunction',
  'agentFunctionResponse',
];

interface ExtractOutcome {
  message?: A2UIMessage;
  issue?: AdapterIssue;
}

function parseError(index: number, message: string): ExtractOutcome {
  return { issue: { code: 'parse-error', message, messageIndex: index } };
}

export function extractMessage(value: unknown, index: number): ExtractOutcome {
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    return parseError(index, 'stream entry is not a readable JSON object');
  }
  if (typeof value !== 'object' || value === null || isArray) {
    return parseError(index, 'stream entry is not a JSON object');
  }
  const envelope = value as Record<string, unknown>;
  const ownData = new Map<PropertyKey, unknown>();
  let names: (string | symbol)[];
  try {
    names = Reflect.ownKeys(envelope);
  } catch {
    return parseError(index, 'stream entry keys are not readable');
  }
  for (const name of names) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(envelope, name);
    } catch {
      return parseError(index, 'stream entry descriptor is not readable');
    }
    if (descriptor === undefined) {
      return parseError(index, 'stream entry descriptor is not readable');
    }
    if (!('value' in descriptor)) {
      return parseError(index, 'stream entry contains an accessor property');
    }
    ownData.set(name, descriptor.value);
  }
  const present: A2UIMessageKind[] = [];
  for (const key of MESSAGE_KEYS) {
    if (ownData.has(key)) present.push(key);
  }
  if (present.length === 0) {
    return {
      issue: {
        code: 'unknown-message-kind',
        message: 'envelope carries none of the A2UI message keys',
        messageIndex: index,
      },
    };
  }
  if (present.length > 1) {
    return {
      issue: {
        code: 'duplicate-message-key',
        message: `envelope carries multiple message keys: ${present.join(', ')}`,
        messageIndex: index,
      },
    };
  }
  const kind = present[0]!;
  const payload = ownData.get(kind);
  let payloadIsArray = false;
  try {
    payloadIsArray = Array.isArray(payload);
  } catch {
    return {
      issue: {
        code: 'invalid-message-payload',
        message: `"${kind}" payload is not a JSON object`,
        messageIndex: index,
      },
    };
  }
  if (typeof payload !== 'object' || payload === null || payloadIsArray) {
    return {
      issue: {
        code: 'invalid-message-payload',
        message: `"${kind}" payload is not a JSON object`,
        messageIndex: index,
      },
    };
  }
  const payloadCopy: Record<string, unknown> = {};
  let payloadKeys: (string | symbol)[];
  try {
    payloadKeys = Reflect.ownKeys(payload);
  } catch {
    return { issue: { code: 'invalid-message-payload', message: `"${kind}" payload is not readable`, messageIndex: index } };
  }
  for (const key of payloadKeys) {
    if (typeof key !== 'string') {
      return { issue: { code: 'invalid-message-payload', message: `"${kind}" payload carries a symbol key`, messageIndex: index } };
    }
    let payloadDescriptor: PropertyDescriptor | undefined;
    try {
      payloadDescriptor = Object.getOwnPropertyDescriptor(payload, key);
    } catch {
      return { issue: { code: 'invalid-message-payload', message: `"${kind}" payload descriptor is not readable`, messageIndex: index } };
    }
    if (payloadDescriptor === undefined || !('value' in payloadDescriptor)) {
      return { issue: { code: 'invalid-message-payload', message: `"${kind}" payload contains an accessor property`, messageIndex: index } };
    }
    Object.defineProperty(payloadCopy, key, {
      value: payloadDescriptor.value,
      writable: true,
      enumerable: payloadDescriptor.enumerable,
      configurable: true,
    });
  }
  const allowed = new Set<string>(['version', kind]);
  for (const key of names) {
    // Check every own name, not only enumerable ones: a non-enumerable extra
    // key was silently dropped even though message/version read own names.
    if (typeof key !== 'string' || !allowed.has(key)) {
      return {
        issue: {
          code: 'unexpected-envelope-key',
          message: `envelope carries unexpected key "${String(key)}"`,
          messageIndex: index,
        },
      };
    }
  }
  const hasVersion = ownData.has('version');
  const version = hasVersion ? ownData.get('version') : undefined;
  if (hasVersion && version !== undefined && typeof version !== 'string') {
    return parseError(index, 'envelope version must be a string');
  }
  return {
    message: {
      kind,
      payload: payloadCopy,
      ...(typeof version === 'string' ? { version } : {}),
    },
  };
}

function extractAll(values: unknown[], issues: AdapterIssue[]): A2UIMessage[] {
  const messages: A2UIMessage[] = [];
  for (let i = 0; i < values.length; i++) {
    const outcome = extractMessage(values[i], i);
    if (outcome.message) messages.push({ ...outcome.message, messageIndex: i });
    if (outcome.issue) issues.push({ ...outcome.issue, messageIndex: i });
  }
  return messages;
}

export interface ParsedSpec {
  messages: A2UIMessage[];
  issues: AdapterIssue[];
}

/**
 * Accepts, in order of detection:
 * - the official example wrapper `{ name, description, messages: [...] }`
 * - a bare JSON array of envelope messages
 * - a single envelope message object
 * - JSONL text (one envelope message per line)
 */
export function parseA2UISpec(input: string): ParsedSpec {
  if (typeof input !== 'string') {
    throw new RangeError('adapter input must be a string');
  }
  const issues: AdapterIssue[] = [];
  const trimmed = input.trim();
  if (trimmed === '') {
    return { messages: [], issues: [{ code: 'parse-error', message: 'input is empty' }] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return parseJsonl(trimmed);
  }
  if (Array.isArray(parsed)) {
    return { messages: extractAll(parsed, issues), issues };
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const candidate = parsed as Record<string, unknown>;
    // A messages array marks the example wrapper only when the object is not
    // also an envelope. Otherwise an envelope carrying both message keys and
    // `messages` would be silently reduced to the wrapper's (possibly empty)
    // message list instead of being rejected as an unexpected key.
    const hasEnvelopeKey = MESSAGE_KEYS.some((key) => Object.hasOwn(candidate, key));
    if (!hasEnvelopeKey && Array.isArray(candidate['messages'])) {
      return { messages: extractAll(candidate['messages'], issues), issues };
    }
    const single = extractMessage(parsed, 0);
    if (single.message) return { messages: [{ ...single.message, messageIndex: 0 }], issues };
    return { messages: [], issues: single.issue ? [single.issue] : [] };
  }
  return {
    messages: [],
    issues: [{ code: 'parse-error', message: 'top-level JSON value is not an object or array' }],
  };
}

function parseJsonl(text: string): ParsedSpec {
  const issues: AdapterIssue[] = [];
  const messages: A2UIMessage[] = [];
  const lines = text.split(/\r?\n/);
  let index = 0;
  for (const line of lines) {
    const content = line.trim();
    if (content === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(content);
    } catch {
      issues.push({ code: 'parse-error', message: 'line is not valid JSON', messageIndex: index });
      index += 1;
      continue;
    }
    const outcome = extractMessage(value, index);
    if (outcome.message) messages.push({ ...outcome.message, messageIndex: index });
    if (outcome.issue) issues.push(outcome.issue);
    index += 1;
  }
  return { messages, issues };
}
