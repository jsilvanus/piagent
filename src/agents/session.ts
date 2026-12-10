import {
  type AgentManifest,
  type AgentRuntimeState,
  type AgentStatus,
  type ChatMessage,
  type AgentChatInput,
} from '../types.js';
import type { OllamaClient } from '../ollama/client.js';
import type { PriorityScheduler } from '../ollama/scheduler.js';
import type { McpBridge } from '../mcp/bridge.js';
import type { AgentEventBroker } from '../messaging/events.js';

export interface RunTurnResult {
  turnId: string;
  agentId: string;
  response: string;
  toolCallsExecuted: Array<{ tool: string; args: unknown; result: unknown }>;
  done: boolean;
}

export interface SessionOptions {
  /**
   * 'off' (default): tools are offered to the model and calls are logged, but never executed.
   * 'all': tool calls the agent is allowed to make are executed against the MCP gateway.
   */
  toolExecution?: 'off' | 'all';
}

/** True when `name` matches an allowlist entry: exact name, or a prefix ending in '*' (e.g. "cameras:*"). */
export function toolMatches(name: string, patterns: string[]): boolean {
  return patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}

export class AgentSessionManager {
  private activeTurns: Map<string, { turnId: string; abortController: AbortController }> = new Map();
  private states: Map<string, AgentRuntimeState> = new Map();
  private readonly toolExecution: 'off' | 'all';

  constructor(
    private ollamaClient: OllamaClient,
    private scheduler: PriorityScheduler,
    private mcpBridge: McpBridge,
    private eventBroker: AgentEventBroker,
    options: SessionOptions = {}
  ) {
    this.toolExecution = options.toolExecution ?? 'off';
  }

  /**
   * Build Ollama tool definitions for the tools this agent is allowed to use,
   * using the tool list the MCP gateway reports. Returns [] when the agent has no tools
   * or the gateway is unreachable.
   */
  private async buildToolDefinitions(manifest: AgentManifest, token?: string): Promise<unknown[]> {
    if (!manifest.tools || manifest.tools.length === 0) return [];
    const available = await this.mcpBridge.listTools(token);
    return available
      .filter((t) => toolMatches(t.name, manifest.tools))
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description ?? '',
          parameters: t.inputSchema ?? { type: 'object', properties: {} },
        },
      }));
  }

  /** Get current runtime state for an agent */
  getState(manifest: AgentManifest): AgentRuntimeState {
    const existing = this.states.get(manifest.id);
    if (existing) {
      existing.manifest = manifest;
      return existing;
    }
    const fresh: AgentRuntimeState = {
      manifest,
      status: 'idle',
    };
    this.states.set(manifest.id, fresh);
    return fresh;
  }

  /** Stop / interrupt an agent's active execution */
  stop(agentId: string, reason = 'Preempted by operator/system'): boolean {
    const active = this.activeTurns.get(agentId);
    let stopped = false;

    if (active) {
      active.abortController.abort(reason);
      this.activeTurns.delete(agentId);
      stopped = true;
    }

    // Cancel in scheduler queue if waiting
    const cancelledQueued = this.scheduler.cancelAgent(agentId, reason);
    if (cancelledQueued > 0) stopped = true;

    let state = this.states.get(agentId);
    if (!state) {
      state = {
        manifest: { id: agentId } as AgentManifest,
        status: 'interrupted',
      };
      this.states.set(agentId, state);
    } else {
      state.status = 'interrupted';
      state.currentTurnId = undefined;
    }

    this.eventBroker.emit({
      type: 'agent.interrupted',
      agentId,
      data: { reason, wasRunning: stopped },
    });

    return stopped;
  }

  /** Execute a turn with the agent */
  async runTurn(
    manifest: AgentManifest,
    input: AgentChatInput,
    externalSignal?: AbortSignal
  ): Promise<RunTurnResult> {
    const agentId = manifest.id;
    const turnId = `turn_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const abortController = new AbortController();

    // Link external abort signal if provided
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw new Error('Run aborted by caller');
      }
      externalSignal.addEventListener('abort', () => abortController.abort(externalSignal.reason));
    }

    // Stop previous turn if still running for this agent
    if (this.activeTurns.has(agentId)) {
      this.stop(agentId, 'New turn preempted previous execution');
    }

    this.activeTurns.set(agentId, { turnId, abortController });
    const state = this.getState(manifest);
    state.status = 'running';
    state.currentTurnId = turnId;
    state.lastExecutionAt = new Date().toISOString();

    this.eventBroker.emit({
      type: 'agent.started',
      agentId,
      data: { turnId, input: input.message },
    });

    const messages: ChatMessage[] = [];

    // 1. System prompt
    if (manifest.systemPrompt) {
      messages.push({
        role: 'system',
        content: manifest.systemPrompt,
      });
    }

    // 2. Prior context if provided, or single message
    if (input.messages && input.messages.length > 0) {
      messages.push(...input.messages);
    } else if (input.message) {
      messages.push({
        role: 'user',
        content: input.message,
      });
    }

    const toolCallsExecuted: Array<{ tool: string; args: unknown; result: unknown }> = [];

    try {
      const responseText = await this.scheduler.enqueue(
        agentId,
        manifest.priority,
        async (signal: AbortSignal) => {
          if (signal.aborted) throw new Error('Turn aborted in queue');

          // Query Ollama
          const toolDefs = await this.buildToolDefinitions(manifest, input.token);
          const ollamaRes = await this.ollamaClient.chat({
            model: manifest.model,
            messages,
            format: input.format === 'json' ? 'json' : undefined,
            temperature: manifest.temperature,
            tools: toolDefs.length > 0 ? toolDefs : undefined,
            signal,
          });

          let text = ollamaRes.message?.content || '';

          // Emit thought/response chunk
          this.eventBroker.emit({
            type: 'agent.thought',
            agentId,
            data: { turnId, content: text },
          });

          // Check if Ollama emitted structured tool calls
          const rawToolCalls = ollamaRes.message?.tool_calls;
          if (rawToolCalls && rawToolCalls.length > 0) {
            for (const tc of rawToolCalls) {
              const toolName = tc.function.name;
              const toolArgs = tc.function.arguments;

              this.eventBroker.emit({
                type: 'agent.tool_call',
                agentId,
                data: { turnId, tool: toolName, args: toolArgs },
              });

              // Guard: the model may only call tools this agent is allowed to use,
              // and nothing runs unless PIAGENT_TOOL_EXECUTION=all.
              if (!toolMatches(toolName, manifest.tools ?? [])) {
                toolCallsExecuted.push({ tool: toolName, args: toolArgs, result: { error: 'tool not allowed for this agent' } });
                continue;
              }
              if (this.toolExecution !== 'all') {
                toolCallsExecuted.push({ tool: toolName, args: toolArgs, result: { skipped: 'tool execution disabled (PIAGENT_TOOL_EXECUTION=off)' } });
                continue;
              }

              try {
                const res = await this.mcpBridge.callTool(toolName, toolArgs as Record<string, unknown>, input.token);
                toolCallsExecuted.push({ tool: toolName, args: toolArgs, result: res });

                this.eventBroker.emit({
                  type: 'agent.tool_result',
                  agentId,
                  data: { turnId, tool: toolName, result: res },
                });
              } catch (toolErr) {
                const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
                toolCallsExecuted.push({ tool: toolName, args: toolArgs, result: { error: errMsg } });
              }
            }
          }

          return text;
        },
        abortController.signal
      );

      state.status = 'idle';
      state.currentTurnId = undefined;

      this.eventBroker.emit({
        type: 'agent.finished',
        agentId,
        data: { turnId, response: responseText, toolCallsExecuted },
      });

      return {
        turnId,
        agentId,
        response: responseText,
        toolCallsExecuted,
        done: true,
      };
    } catch (err) {
      if (abortController.signal.aborted) {
        state.status = 'interrupted';
        state.currentTurnId = undefined;
        throw new Error(`Turn interrupted: ${abortController.signal.reason || 'aborted'}`);
      }
      state.status = 'error';
      state.error = err instanceof Error ? err.message : String(err);
      state.currentTurnId = undefined;

      this.eventBroker.emit({
        type: 'agent.error',
        agentId,
        data: { turnId, error: state.error },
      });

      throw err;
    } finally {
      this.activeTurns.delete(agentId);
    }
  }
}
