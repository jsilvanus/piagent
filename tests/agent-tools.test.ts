import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSessionManager, toolMatches } from '../src/agents/session.js';
import { AgentEventBroker } from '../src/messaging/events.js';
import { PriorityScheduler } from '../src/ollama/scheduler.js';
import type { AgentManifest } from '../src/types.js';

const TOOLS = [
  { name: 'rundown_current', description: 'Current rundown item', inputSchema: { type: 'object', properties: {} } },
  { name: 'atem_switch', description: 'Switch ATEM input', inputSchema: { type: 'object', properties: { input: { type: 'number' } } } },
  { name: 'cameras:status', description: 'Camera status', inputSchema: { type: 'object', properties: {} } },
];

function manifest(tools: string[]): AgentManifest {
  return {
    id: 't', name: 't', model: 'gemma3:1b', systemPrompt: 'test', priority: 'interactive', tools,
    messaging: { canReceiveDirect: true, subscriptions: [] }, createdAt: '', updatedAt: '',
  } as unknown as AgentManifest;
}

function harness(toolExecution: 'off' | 'all', toolCalls: Array<{ function: { name: string; arguments: Record<string, unknown> } }>) {
  const chatCalls: Array<{ tools?: unknown[] }> = [];
  const executed: string[] = [];
  let first = true;
  const ollama = {
    async chat(opts: { tools?: unknown[] }) {
      chatCalls.push({ tools: opts.tools });
      if (first) { first = false; return { message: { content: '', tool_calls: toolCalls } }; }
      return { message: { content: 'done' } };
    },
  };
  const bridge = {
    async listTools() { return TOOLS; },
    async callTool(name: string) { executed.push(name); return { ok: true }; },
  };
  const broker = new AgentEventBroker();
  const mgr = new AgentSessionManager(ollama as any, new PriorityScheduler(1), bridge as any, broker, { toolExecution });
  return { mgr, chatCalls, executed };
}

test('toolMatches supports exact names and trailing wildcards', () => {
  assert.equal(toolMatches('atem_switch', ['atem_switch']), true);
  assert.equal(toolMatches('cameras:status', ['cameras:*']), true);
  assert.equal(toolMatches('atem_switch', ['cameras:*']), false);
  assert.equal(toolMatches('rundown_current', []), false);
});

test('offers only the agent\'s allowed tools to Ollama', async () => {
  const { mgr, chatCalls } = harness('off', []);
  await mgr.runTurn(manifest(['rundown_current', 'cameras:*']), { message: 'hi' } as any);
  const names = (chatCalls[0]!.tools as Array<{ function: { name: string } }>).map((t) => t.function.name).sort();
  assert.deepEqual(names, ['cameras:status', 'rundown_current']);
});

test('sends no tools when the agent has none', async () => {
  const { mgr, chatCalls } = harness('off', []);
  await mgr.runTurn(manifest([]), { message: 'hi' } as any);
  assert.equal(chatCalls[0]!.tools, undefined);
});

test('does not execute tool calls by default (PIAGENT_TOOL_EXECUTION off)', async () => {
  const { mgr, executed } = harness('off', [{ function: { name: 'rundown_current', arguments: {} } }]);
  const res = await mgr.runTurn(manifest(['rundown_current']), { message: 'hi' } as any);
  assert.deepEqual(executed, []);
  assert.match(JSON.stringify(res.toolCallsExecuted), /tool execution disabled/);
});

test('refuses tools outside the agent allowlist even when execution is on', async () => {
  const { mgr, executed } = harness('all', [{ function: { name: 'atem_switch', arguments: { input: 1 } } }]);
  const res = await mgr.runTurn(manifest(['rundown_current']), { message: 'hi' } as any);
  assert.deepEqual(executed, []);
  assert.match(JSON.stringify(res.toolCallsExecuted), /not allowed/);
});

test('executes an allowed tool when execution is on', async () => {
  const { mgr, executed } = harness('all', [{ function: { name: 'rundown_current', arguments: {} } }]);
  await mgr.runTurn(manifest(['rundown_current']), { message: 'hi' } as any);
  assert.deepEqual(executed, ['rundown_current']);
});
