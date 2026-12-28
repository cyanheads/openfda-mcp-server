/**
 * @fileoverview The arguments a tool's handler receives for a raw `tools/call`,
 * read through the framework's own argument parsing: dropped client keys, key
 * aliases, value repairs, then the input schema. `tool.input.parse()` runs the
 * schema alone, so it cannot say what a deployed server accepts.
 * @module tests/helpers/parsed-arguments
 */

import { type RunToolContractOptions, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';

/**
 * What `tool`'s handler would receive for `args`, under the switches `createApp({ input })`
 * takes. The handler itself never runs. Rejects with `<reason>: <message>` as the client gets it.
 */
export async function parsedArguments(
  tool: AnyToolDefinition,
  args: Record<string, unknown>,
  input?: RunToolContractOptions['input'],
): Promise<Record<string, unknown>> {
  let received: Record<string, unknown> | undefined;
  const capture: AnyToolDefinition = {
    ...tool,
    handler: (parsed: Record<string, unknown>) => {
      received = parsed;
      throw new Error('Arguments captured before the handler ran.');
    },
  };
  const result = await runToolContract(capture, args, { ...(input && { input }) });
  if (received) return received;
  const { error } = result.structuredContent as {
    error: { data?: { reason?: string }; message: string };
  };
  throw new Error(`${error.data?.reason}: ${error.message}`);
}
