// Which terminal app opens a new window, and how. The default is the one you started airecall from;
// a setting (More → Terminal) can pick another installed one.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { shq, validPath } from './resume.ts';
import { windowsLine } from './tools.ts';
import { HOME } from './util.ts';

export interface TerminalApp {
  id: string;
  label: string;
  installed: boolean;
  /** can be told to run a command in the new window (else: opened in the folder, command on the clipboard) */
  runs: boolean;
}

/** macOS terminals: app bundle name, and how to spot it as the one airecall runs in */
const MAC = [
  { id: 'terminal', label: 'Terminal', bundle: 'Terminal', env: () => process.env.TERM_PROGRAM === 'Apple_Terminal' },
  { id: 'iterm', label: 'iTerm2', bundle: 'iTerm', env: () => process.env.TERM_PROGRAM === 'iTerm.app' },
  { id: 'ghostty', label: 'Ghostty', bundle: 'Ghostty', env: () => process.env.TERM_PROGRAM === 'ghostty' },
  { id: 'wezterm', label: 'WezTerm', bundle: 'WezTerm', env: () => process.env.TERM_PROGRAM === 'WezTerm' },
  { id: 'kitty', label: 'kitty', bundle: 'kitty', env: () => !!process.env.KITTY_WINDOW_ID },
  { id: 'alacritty', label: 'Alacritty', bundle: 'Alacritty', env: () => !!(process.env.ALACRITTY_WINDOW_ID || process.env.ALACRITTY_SOCKET) },
  { id: 'warp', label: 'Warp', bundle: 'Warp', env: () => process.env.TERM_PROGRAM === 'WarpTerminal' },
] as const;

const WIN = [
  { id: 'wt', label: 'Windows Terminal' },
  { id: 'powershell', label: 'PowerShell window' },
] as const;

function macInstalled(bundle: string): boolean {
  if (process.platform !== 'darwin') return false;
  return ['/Applications', '/Applications/Utilities', '/System/Applications/Utilities', path.join(HOME, 'Applications')].some((d) => fs.existsSync(path.join(d, bundle + '.app')));
}

function cwdUrl(dir: string, host = os.hostname()): string {
  return `file://${encodeURIComponent(host)}${dir.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * OSC 7: tells the terminal which folder the tab is in. Terminal and iTerm2 show it in the title, so an
 * agent started in the picker's terminal shows its project there, not the folder airecall was run from.
 * Every path segment is percent-encoded, so no byte of the path can end or extend the escape sequence.
 */
export function cwdMark(dir: string, host?: string): string {
  return `\x1b]7;${cwdUrl(dir, host)}\x07`;
}

/** Terminals this machine can use, for the setting. */
export function terminalApps(): TerminalApp[] {
  if (process.platform === 'darwin') return MAC.map((t) => ({ id: t.id, label: t.label, installed: macInstalled(t.bundle), runs: t.id !== 'warp' }));
  if (process.platform === 'win32') return WIN.map((t) => ({ id: t.id, label: t.label, installed: true, runs: true }));
  return [{ id: 'default', label: process.env.TERMINAL ? path.basename(process.env.TERMINAL) : 'x-terminal-emulator', installed: true, runs: true }];
}

/** The terminal to use: the setting if it is installed, else the one airecall runs in, else the system's. */
export function pickTerminal(setting?: string): string {
  const apps = terminalApps().filter((t) => t.installed);
  if (setting && apps.some((t) => t.id === setting)) return setting;
  if (process.platform === 'darwin') {
    const here = MAC.find((t) => t.env());
    return here && macInstalled(here.bundle) ? here.id : 'terminal';
  }
  return apps[0]?.id ?? 'default';
}

/** Words of a command as one POSIX line (catalog words stay bare, the rest quoted). */
const line = (argv: string[]) => argv.map((a) => (/^[A-Za-z0-9._/:@-]+$/.test(a) ? a : shq(a))).join(' ');
const userShell = () => (/^\/[A-Za-z0-9._/-]+$/.test(process.env.SHELL ?? '') ? process.env.SHELL! : '/bin/zsh');

export interface Opened {
  terminal: string;
  /** shown to the user: e.g. the command went to the clipboard */
  note?: string;
}

/** Only user-facing errors, never raw subprocess output or command arguments. */
export class TerminalLaunchError extends Error {}

const run = promisify(execFile);

/**
 * New terminal window in `target`, running `argv` (an agent's resume or start command) when given.
 * The path and the command never pass through a shell we build from text we didn't validate:
 * macOS Terminal/iTerm get the command as an osascript *argument*; the others get argv through `open --args`
 * and run `$SHELL -lc '<command>; exec $SHELL -l'` so your PATH is loaded and the window stays open after.
 * Windows/Linux: the path only travels as cwd; the command is fixed words + a validated id.
 */
export async function openTerminal(target: string, argv: string[] | undefined, setting?: string): Promise<Opened> {
  const quiet = () => {};
  const id = pickTerminal(setting);
  const label = terminalApps().find((t) => t.id === id)?.label ?? id;
  if (process.platform === 'darwin') {
    const mac = MAC.find((t) => t.id === id)!;
    const open = async (args: string[]) => {
      try {
        await run('open', args);
      } catch {
        throw new TerminalLaunchError(`Could not open ${label}. Check your terminal choice in More → Terminal.`);
      }
    };
    const plain = () => {
      switch (id) {
        case 'ghostty':
          return open(['-na', mac.bundle, '--args', `--working-directory=${target}`]);
        case 'wezterm':
          return open(['-na', mac.bundle, '--args', 'start', '--cwd', target]);
        case 'kitty':
          return open(['-na', mac.bundle, '--args', '--directory', target]);
        case 'alacritty':
          return open(['-na', mac.bundle, '--args', '--working-directory', target]);
        default:
          return open(['-a', mac.bundle, target]); // Terminal, iTerm and Warp open a window in a folder given this way
      }
    };
    if (!validPath(target, 'darwin')) throw new TerminalLaunchError('Refusing that folder path.');
    if (!argv) {
      await plain();
      return { terminal: label };
    }
    const cmd = line(argv);
    const sh = userShell();
    const keep = ['-lc', `${cmd}; exec ${shq(sh)} -l`];
    switch (id) {
      case 'terminal':
      case 'iterm': {
        const script =
          id === 'iterm'
            ? ['on run argv', 'tell application "iTerm"', 'activate', 'set w to (create window with default profile)', 'tell current session of w to write text (item 1 of argv)', 'end tell', 'end run']
            : ['on run argv', 'tell application "Terminal"', 'activate', 'do script (item 1 of argv)', 'end tell', 'end run'];
        // The shell's next prompt (and its directory hook) comes only after the agent exits.
        // Type printable text into the new window. printf emits OSC 7 after cd succeeds.
        const command = `cd ${shq(target)} && printf '\\033]7;%s\\007' ${shq(cwdUrl(target))} && ${cmd}`;
        try {
          await run('osascript', [...script.flatMap((l) => ['-e', l]), command]);
        } catch {
          throw new TerminalLaunchError(`Could not send the command to ${label}. Check Privacy & Security → Automation in System Settings or choose another terminal.`);
        }
        return { terminal: label };
      }
      case 'ghostty':
        await open(['-na', mac.bundle, '--args', `--working-directory=${target}`, '-e', sh, ...keep]);
        return { terminal: label };
      case 'wezterm':
        await open(['-na', mac.bundle, '--args', 'start', '--cwd', target, '--', sh, ...keep]);
        return { terminal: label };
      case 'kitty':
        await open(['-na', mac.bundle, '--args', '--directory', target, sh, ...keep]);
        return { terminal: label };
      case 'alacritty':
        await open(['-na', mac.bundle, '--args', '--working-directory', target, '-e', sh, ...keep]);
        return { terminal: label };
      default: {
        // Warp can't be told to run a command: open it in the folder, the command goes to the clipboard
        await plain();
        const pb = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
        pb.on('error', quiet);
        pb.stdin.end(cmd);
        return { terminal: label, note: `${label} opened in the folder; the command is on your clipboard: paste it there.` };
      }
    }
  }
  if (process.platform === 'win32') {
    const l = argv && windowsLine(argv, "'"); // catalog words + validated id/prompt only
    const run = l ? ['powershell', '-NoExit', '-Command', l] : [];
    const ps = () =>
      spawn('cmd', ['/c', 'start', '""', 'powershell', '-NoExit', ...(l ? ['-Command', `"${l}"`] : [])], { cwd: target, detached: true, stdio: 'ignore', windowsVerbatimArguments: true })
        .on('error', quiet)
        .unref();
    if (id === 'powershell') {
      ps();
      return { terminal: label };
    }
    // Windows Terminal: `-d .` = its own cwd, so the path never enters wt's command line
    // (wt splits on `;`, which is legal in folder names)
    const wt = spawn('wt', ['-d', '.', ...run], { cwd: target, detached: true, stdio: 'ignore' });
    wt.on('error', ps); // wt.exe not installed
    wt.unref();
    return { terminal: label };
  }
  const term = process.env.TERMINAL && /^[A-Za-z0-9._/-]+$/.test(process.env.TERMINAL) ? process.env.TERMINAL : 'x-terminal-emulator';
  const linux = (bin: string, next?: () => void) =>
    spawn(bin, argv ? ['-e', ...argv] : [], { cwd: target, detached: true, stdio: 'ignore' }).on('error', next ?? quiet).unref();
  linux(term, term === 'x-terminal-emulator' ? undefined : () => linux('x-terminal-emulator'));
  return { terminal: label };
}
