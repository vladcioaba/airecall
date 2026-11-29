import fs from 'node:fs';
import type { Contribution, Session } from '../types.ts';
import type { Tool } from '../tools.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, dict, join, num, oneLine, readJson, redact, safeKey, str, toMs } from '../util.ts';
import { editorUserDirs } from './vscode.ts';

/**
 * Cline and its forks Roo Code and Kilo Code. Their task list is an array of HistoryItem
 * (cline/cline apps/vscode/src/shared/HistoryItem.ts):
 *   { id, ts, task, tokensIn, tokensOut, cacheWrites?, cacheReads?, totalCost, cwdOnTaskInitialization?, modelId? }
 * Locations: ~/.cline/data/tasks/taskHistory.json (Cline's shared store for VS Code, CLI and JetBrains,
 * per its .clinerules/storage.md) and, for older or forked builds,
 * <editor>/User/globalStorage/<extension id>/state/taskHistory.json.
 * Tasks are resumed inside the editor extension, so these sessions have no terminal resume command.
 */
const EXTENSIONS: [extId: string, tool: Tool][] = [
  ['saoudrizwan.claude-dev', 'cline'],
  ['rooveterinaryinc.roo-cline', 'roo'],
  ['kilocode.kilo-code', 'kilo'],
];

export async function scanCline(): Promise<Contribution[]> {
  const files: [string, Tool][] = [[join(HOME, '.cline', 'data', 'tasks', 'taskHistory.json'), 'cline']];
  for (const user of editorUserDirs())
    for (const [ext, tool] of EXTENSIONS) files.push([join(user, 'globalStorage', ext, 'state', 'taskHistory.json'), tool]);

  const byKey = new Map<string, Contribution>();
  const seen = new Set<string>();
  for (const [file, tool] of files) {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const items = readJson<unknown>(file);
    if (!Array.isArray(items)) continue;
    for (const it of items.slice(0, 10_000) as any[]) {
      const cwd = str(it?.cwdOnTaskInitialization);
      if (!cwd || !validSessionId(it.id) || seen.has(tool + it.id) || it.executionTarget === 'cloud') continue;
      seen.add(tool + it.id);
      const task = typeof it.task === 'string' ? it.task : '';
      const s: Session = { tool, id: it.id, file, userMessages: 0, toolCalls: 0, topTools: dict(), usageDaily: dict() };
      s.start = s.end = toMs(it.ts);
      s.firstPrompt = task ? oneLine(redact(task), 200) : undefined;
      s.title = task ? oneLine(redact(task), 80) : undefined;
      s.lastPrompt = task ? oneLine(redact(task), 300) : undefined;
      s.tokens = { input: num(it.tokensIn), output: num(it.tokensOut), cacheRead: num(it.cacheReads), cacheWrite: num(it.cacheWrites) };
      if (num(it.totalCost) > 0) s.costUSD = num(it.totalCost);
      const model = safeKey(it.modelId);
      if (model) s.models = [model];
      if (s.end) addDaily(s.usageDaily!, s.end, model ?? 'unknown', s.tokens);
      const key = tool + '\0' + cwd;
      const c = byKey.get(key) ?? byKey.set(key, { path: cwd, tools: [tool], sessions: [] }).get(key)!;
      c.sessions!.push(s);
    }
  }
  return [...byKey.values()];
}
