import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createSdkMcpServer, query, tool, type CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import type { FixerConfig } from './config.js';

export const RESCAN_SERVER = 'health';
export const RESCAN_TOOL = `mcp__${RESCAN_SERVER}__rescan`;

/** Built-in tools the agent gets: files only. No shell, no web, no subagents. */
export const AGENT_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'];

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

/** The path a file tool call touches, resolved through symlinks as far as the path exists. */
function resolveTarget(repo: string, raw: string): string {
  let abs = path.resolve(repo, raw);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(abs), ...rest.reverse());
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) return abs;
      rest.push(path.basename(abs));
      abs = parent;
    }
  }
}

/**
 * Permission check for every tool call that needs one: file tools only inside the clone and never in `.git`,
 * the rescan tool always, anything else never.
 */
export function makeCanUseTool(repoPath: string): CanUseTool {
  const repo = realpathSync(repoPath);
  return async (toolName, input) => {
    if (toolName === RESCAN_TOOL) return { behavior: 'allow', updatedInput: input };
    if (!AGENT_TOOLS.includes(toolName)) return { behavior: 'deny', message: `${toolName} is not available in this task` };
    const raw = [input.file_path, input.path, input.notebook_path].find((v): v is string => typeof v === 'string') ?? '.';
    const target = resolveTarget(repo, raw);
    if (!inside(target, repo)) return { behavior: 'deny', message: 'Only files inside the repository can be used' };
    if (inside(target, path.join(repo, '.git'))) return { behavior: 'deny', message: 'The .git directory is off limits' };
    return { behavior: 'allow', updatedInput: input };
  };
}

/** The agent process's environment: what Claude Code needs to run and authenticate, nothing else. */
export function agentEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { CLAUDE_AGENT_SDK_CLIENT_APP: 'vcs-fixer/0.1.0' };
  for (const key of ['PATH', 'HOME', 'ANTHROPIC_API_KEY', 'LANG', 'TMPDIR']) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return out;
}

export interface AgentRun {
  summary: string;
  costUsd: number;
  turns: number;
  /** Why the run ended early: budget, turns or an error. Undefined when it finished. */
  stopped?: string;
}

/**
 * One headless Claude Agent SDK run in the clone. The repository's own `.claude/` settings, hooks, CLAUDE.md and
 * `.mcp.json` are not loaded (`settingSources: []`, `strictMcpConfig`), so nothing in a customer repository can run.
 */
export async function runAgent(
  prompt: string,
  repoPath: string,
  config: FixerConfig,
  budgetUsd: number,
  rescan: () => Promise<string>,
): Promise<AgentRun> {
  const server = createSdkMcpServer({
    name: RESCAN_SERVER,
    version: '0.1.0',
    alwaysLoad: true,
    timeout: 3_600_000,
    tools: [
      tool('rescan', 'Run the full health scan on the current working tree and report scores and failing steps.', {}, async () => ({
        content: [{ type: 'text', text: await rescan() }],
      })),
    ],
  });
  const q = query({
    prompt,
    options: {
      model: config.model,
      cwd: repoPath,
      maxTurns: config.maxTurnsPerFix,
      maxBudgetUsd: budgetUsd,
      tools: AGENT_TOOLS,
      canUseTool: makeCanUseTool(repoPath),
      mcpServers: { [RESCAN_SERVER]: server },
      strictMcpConfig: true,
      settingSources: [],
      permissionMode: 'default',
      persistSession: false,
      env: agentEnv(),
    },
  });
  let summary = '';
  for await (const message of q) {
    if (message.type !== 'result') continue;
    const turns = message.num_turns;
    const costUsd = message.total_cost_usd;
    if (message.subtype === 'success') summary = message.result;
    return {
      summary: summary.trim(),
      costUsd,
      turns,
      ...(message.subtype === 'success' ? {} : { stopped: message.subtype }),
    };
  }
  return { summary: '', costUsd: 0, turns: 0, stopped: 'no result' };
}
