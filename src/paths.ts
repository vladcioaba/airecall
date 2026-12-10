/**
 * How a folder path read from a tool's own files becomes the project it is listed under.
 * The scan groups by this, and Clean up / Delete match by it, so what Delete removes is exactly
 * what made the project show up: `D:/x`, `d:\x`, `D:\x\`, `/tmp/x` vs `/private/tmp/x` all land on one project.
 */
import fs from 'node:fs';
import path from 'node:path';
import { validPath } from './resume.ts';
import { HOME, stat } from './util.ts';

/** realpath per scan: cleared by resetPaths, so a folder moved or created since is seen as it is now */
const realCache = new Map<string, string>();

/** Folders moved with Move to… / Recover: old path -> new path (only used while the old folder is gone). */
let aliases = new Map<string, string>();

/** Start of a scan: forget cached realpaths, take the current Move aliases. */
export function resetPaths(next: Map<string, string>): void {
  aliases = next;
  realCache.clear();
}

/** Canonical absolute path, or throws for values we refuse to treat as project paths. */
export function normalize(p: unknown): string {
  if (typeof p !== 'string') throw new Error('non-string path');
  const expanded = p.replace(/^~(?=$|\/)/, HOME);
  if (!path.isAbsolute(expanded)) throw new Error('relative path'); // never resolve against our own cwd
  let r = path.resolve(expanded);
  r = r.length > 1 ? r.replace(/\/+$/, '') : r;
  if (!validPath(r)) throw new Error('path with control characters');
  // collapse /tmp vs /private/tmp and case variants on case-insensitive volumes
  let real = realCache.get(r);
  if (real === undefined) {
    try {
      real = fs.realpathSync.native(r);
    } catch {
      real = r;
    }
    realCache.set(r, real);
  }
  return real;
}

/** The path a moved folder's leftovers (old prompts, old sessions) are listed under. */
export function followAlias(key: string, map = aliases): string {
  for (let hop = 0; hop < 5 && map.size; hop++) {
    let next: string | undefined;
    for (const [from, to] of map) {
      if (key !== from && !key.startsWith(from + path.sep)) continue;
      if (stat(from)?.isDirectory()) continue; // the old folder is back: it is its own project again
      next = to + key.slice(from.length);
      break;
    }
    if (!next) break;
    key = next;
  }
  return key;
}

/** The project path a raw path is listed under, or undefined for values the scan refuses. */
export function projectKey(raw: unknown): string | undefined {
  try {
    return followAlias(normalize(raw));
  } catch {
    return undefined;
  }
}

/** Matcher for one project: true for every spelling of its path that the scan files under it. */
export function ofProject(root: string): (raw: unknown) => boolean {
  return (raw) => raw === root || (typeof raw === 'string' && projectKey(raw) === root);
}
