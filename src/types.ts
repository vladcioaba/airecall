import type { Tool } from './tools.ts';
export type { Tool };

export interface Session {
  tool: Tool;
  id: string;
  title?: string;
  /** the title is the opening words of a prompt, so it is not written to the index */
  titleFromPrompt?: boolean;
  firstPrompt?: string;
  start?: number; // epoch ms
  end?: number;
  branch?: string;
  userMessages?: number;
  assistantMessages?: number;
  toolCalls?: number;
  models?: string[];
  /** cacheWrite counts both TTLs; cacheWrite1h is the 1-hour part of it (absent in older data = all 5-minute). */
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
  costUSD?: number;
  linesAdded?: number;
  linesRemoved?: number;
  topTools?: Record<string, number>;
  running?: boolean;
  /** Token usage per local day (YYYY-MM-DD) per model. */
  usageDaily?: Record<string, Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number }>>;
  /** Last thing you asked, and the agent's last text reply (redacted, shortened). Not persisted. */
  lastPrompt?: string;
  lastReply?: string;
  lastReplyAt?: number;
  /** GitHub Copilot billing unit. */
  premiumRequests?: number;
  /** Transcript gone from the agent's dir; known only from airecall's own index. */
  archived?: boolean;
  /** Its folder in AI Recall's conversation archive (Archive, Keep a copy, Save conversations). Set by the scan, not persisted. */
  archive?: string;
  file?: string;
  /** Per tool: calls, failures, calls you denied, time to result. */
  toolStats?: Record<string, ToolStat>;
  /** Failures seen in this session (tool errors, API errors, denials, interruptions). Not persisted. */
  events?: AgentEvent[];
  /** Longest run of identical consecutive tool calls (a stuck agent loops). */
  maxRepeat?: { tool: string; count: number; ts?: number; detail?: string };
  /** Commits the agent made (read from `git commit` output in the transcript). */
  commits?: Commit[];
  /** Agent CLI version (Claude Code writes it on every line). */
  cliVersion?: string;
  /** Active time per local day, ms: gaps of up to 15 minutes between transcript events. */
  activeDaily?: Record<string, number>;
  /** How long each request took, prompt to the agent's last action, ms (capped list). Not persisted. */
  turnMs?: number[];
  /** Skills the session used (and, for Claude Code, the skills it was offered). */
  skills?: SessionSkills;
  /** Claude Code: memory notes and instruction files, by path: put in context, opened, written. Not persisted. */
  memoryUse?: Record<string, MemoryUse>;
  /** Claude Code: how requests went with the memory index in context, and without it. Not persisted. */
  outcome?: { with: Outcome; without: Outcome };
}

export interface MemoryUse {
  loads: number;
  reads: number;
  writes: number;
  lastLoad?: number;
  lastRead?: number;
  firstWrite?: number;
}

export interface Outcome {
  requests: number;
  /** prompts that open by correcting the agent ("no, …", "still broken", "I told you …") */
  corrections: number;
  interrupts: number;
  denied: number;
  calls: number;
  errors: number;
  /** output tokens */
  output: number;
}

/** One skill's use in a session: called by the agent (skill tool, or it read the SKILL.md) or typed by you as /name. */
export interface SkillUse {
  agent: number;
  you: number;
  last?: number;
}

export interface SessionSkills {
  used: Record<string, SkillUse>;
  /** how many skills the agent was offered (Claude Code writes the list into the transcript) */
  offered?: number;
  /** rough size of that list in tokens (characters / 4) */
  listTokens?: number;
  /** names of the offered skills. Not persisted. */
  names?: string[];
}

export interface ToolStat {
  calls: number;
  errors: number;
  denied: number;
  /** summed time from call to result (capped at 10 min per call) and how many calls were timed */
  ms: number;
  timed: number;
}

export interface AgentEvent {
  kind: 'tool' | 'api' | 'denied' | 'interrupted';
  tool?: string;
  /** first line of the error, redacted */
  text: string;
  /** what the call was about: command, file, pattern (redacted) */
  detail?: string;
  ts?: number;
}

export interface Commit {
  /** absent when the commit printed nothing (git commit -q) */
  hash?: string;
  branch?: string;
  subject?: string;
  ts?: number;
}

export interface MemoryFile {
  tool: Tool;
  name: string;
  path: string;
  type?: string;
  description?: string;
  content: string;
  mtime: number;
}

export interface Todo {
  title: string;
  status: string;
  description?: string;
}

export interface Prompt {
  tool: Tool;
  text: string;
  ts: number;
  /** the session it was typed in, when the tool's history says (Claude's history.jsonl) */
  sid?: string;
}

export interface InstructionFile {
  name: string; // relative to project root
  path: string;
  size: number;
  mtime: number;
}

export interface GitInfo {
  branch?: string;
  remote?: string;
}

export interface Project {
  id: string; // stable slug from path
  path: string;
  name: string;
  exists: boolean;
  tools: Tool[];
  lastActive: number;
  firstSeen: number;
  sessions: Session[];
  memory: MemoryFile[];
  prompts: Prompt[]; // most recent first, capped
  promptCount: number;
  todos: Todo[];
  plans: { tool: Tool; path: string; content: string; mtime: number }[];
  instructions: InstructionFile[];
  git?: GitInfo;
  claudeConfig?: {
    mcpServers: string[];
    allowedTools: number;
    lastCostUSD?: number;
    lastSessionId?: string;
  };
  totals: { costUSD: number; inputTokens: number; outputTokens: number; sessions: number };
  /** /commands typed in Claude Code, from its prompt history: it outlives the transcripts Claude Code deletes */
  typed?: { since: number; list: { name: string; ts: number; sid?: string }[] };
}

/** Partial contribution an adapter makes for a single project path. */
export type Contribution = Partial<Omit<Project, 'id' | 'path' | 'name' | 'exists' | 'totals'>> & { path: string };
