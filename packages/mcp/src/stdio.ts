import { StringDecoder } from 'node:string_decoder';
import { handleMcpLine, type McpServerDeps } from './server';
import type { JsonRpcResponse } from './types';

const LINE_BYTE_OVERHEAD = 64 * 1024;
const JSON_STRING_ESCAPE_FACTOR = 6;
const MAX_SPEC_ARGUMENTS_PER_FRAME = 3;

/**
 * Upper bound for one newline-delimited JSON-RPC frame. A spec up to
 * maxSpecBytes can expand by up to 6x when JSON-escaped (e.g. \u00XX), and
 * genui_verify accepts three independently size-capped string arguments
 * (bundle, publicKey, spec), so a legal frame can carry three such strings plus
 * the JSON-RPC envelope and smaller arguments.
 */
export function mcpLineByteLimitForSpecBytes(maxSpecBytes: number): number {
  if (typeof maxSpecBytes !== 'number' || !Number.isSafeInteger(maxSpecBytes) || maxSpecBytes <= 0) {
    throw new RangeError('mcp stdio maxSpecBytes must be a positive safe integer');
  }
  const limit = maxSpecBytes * JSON_STRING_ESCAPE_FACTOR * MAX_SPEC_ARGUMENTS_PER_FRAME + LINE_BYTE_OVERHEAD;
  return limit > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : limit;
}

function readMaxLineBytes(deps: McpServerDeps): number {
  if (deps === null || typeof deps !== 'object') {
    throw new RangeError('mcp stdio deps.maxSpecBytes must be an own data property');
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(deps as object, 'maxSpecBytes');
  } catch {
    throw new RangeError('mcp stdio deps.maxSpecBytes must be an own data property');
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError('mcp stdio deps.maxSpecBytes must be an own data property');
  }
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(deps);
  } catch {
    throw new RangeError('mcp stdio deps must be a plain object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('mcp stdio deps must be a plain object');
  }
  return mcpLineByteLimitForSpecBytes(descriptor.value as number);
}

/**
 * Stdio transport: newline-delimited JSON-RPC in, one JSON response line out
 * per reply-worthy message. Notifications and blank lines produce no output.
 * Oversized frames are dropped without invoking JSON.parse and answered once
 * with an invalid-request error; the stream then resynchronizes at the next
 * newline so a hostile client cannot grow an unbounded line buffer.
 */
export function serveStdio(
  deps: McpServerDeps,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): void {
  const maxLineBytes = readMaxLineBytes(deps);
  const decoder = new StringDecoder('utf8');
  let current = '';
  let currentBytes = 0;
  let discarding = false;

  const writeResponse = (response: JsonRpcResponse): void => {
    output.write(`${JSON.stringify(response)}\n`);
  };
  const writeTooLarge = (): void => {
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: `Invalid Request: line exceeds ${maxLineBytes} byte limit`,
        data: { ganpCode: 'oversize' },
      },
    });
  };
  const resetLine = (): void => {
    current = '';
    currentBytes = 0;
  };
  const emitLine = (line: string): void => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    const response: JsonRpcResponse | undefined = handleMcpLine(normalized, deps);
    if (response !== undefined) writeResponse(response);
  };
  const processText = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      if (newline === -1) {
        const segment = text.slice(start);
        if (discarding) return;
        const bytes = Buffer.byteLength(segment, 'utf8');
        if (currentBytes + bytes > maxLineBytes) {
          resetLine();
          discarding = true;
          writeTooLarge();
          return;
        }
        current += segment;
        currentBytes += bytes;
        return;
      }
      const segment = text.slice(start, newline);
      if (discarding) {
        resetLine();
        discarding = false;
      } else {
        const bytes = Buffer.byteLength(segment, 'utf8');
        if (currentBytes + bytes > maxLineBytes) {
          resetLine();
          writeTooLarge();
        } else {
          current += segment;
          emitLine(current);
          resetLine();
        }
      }
      start = newline + 1;
    }
  };

  input.on('data', (chunk: Buffer | string) => {
    const text =
      typeof chunk === 'string'
        ? chunk
        : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    processText(text);
  });
  input.on('end', () => {
    const tail = decoder.end();
    if (tail.length > 0) processText(tail);
    if (!discarding && current.length > 0) {
      emitLine(current);
      resetLine();
    }
  });
}
