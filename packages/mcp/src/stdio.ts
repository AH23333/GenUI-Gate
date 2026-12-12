import { createInterface } from 'node:readline';
import { handleMcpLine, type McpServerDeps } from './server';
import type { JsonRpcResponse } from './types';

/**
 * Stdio transport: newline-delimited JSON-RPC in, one JSON response line out
 * per reply-worthy message. Notifications and blank lines produce no output.
 */
export function serveStdio(
  deps: McpServerDeps,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): void {
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', (line: string) => {
    const response: JsonRpcResponse | undefined = handleMcpLine(line, deps);
    if (response !== undefined) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  });
}
