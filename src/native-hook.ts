import { postTool } from './http.js';

async function main(): Promise<void> {
  const [connection, phase] = process.argv.slice(2);
  const { url, token } = JSON.parse(Buffer.from(connection ?? '', 'base64').toString());
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk.toString();
    if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('Hook input limit');
  }
  const input = JSON.parse(text);
  const reply = await postTool(url, token, { phase, id: input.tool_use_id, name: input.tool_name, path: input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? input.tool_input?.path, failed: input.hook_event_name === 'PostToolUseFailure' }) as { note?: string };
  // Claude shows this beside the tool's result.
  process.stdout.write(`${JSON.stringify(reply.note ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: reply.note } } : {})}\n`);
}
main().catch(() => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Native file operation denied by the active session policy' } }) + '\n');
  process.exitCode = 2;
});
