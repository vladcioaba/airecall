// Which terminal a new window opens in: the setting if installed, else the one airecall runs in, else the system's.
// HOME must be set before importing (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-term-')));
process.env.HOME = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
for (const k of ['TERM_PROGRAM', 'KITTY_WINDOW_ID', 'ALACRITTY_WINDOW_ID', 'ALACRITTY_SOCKET']) delete process.env[k];

const { cwdMark, pickTerminal, terminalApps } = await import('../src/terminal.ts');
const { loadSettings, saveSettings } = await import('../src/store.ts');
const mac = process.platform === 'darwin';

test('macOS: setting, then the terminal airecall runs in, then Terminal', { skip: !mac }, () => {
  fs.mkdirSync(path.join(home, 'Applications', 'Ghostty.app'), { recursive: true }); // "installed" in ~/Applications
  assert.ok(terminalApps().find((t) => t.id === 'ghostty')!.installed);
  assert.equal(pickTerminal(), 'terminal');
  process.env.TERM_PROGRAM = 'ghostty';
  assert.equal(pickTerminal(), 'ghostty', 'the one airecall was started from');
  assert.equal(pickTerminal('terminal'), 'terminal', 'the setting wins');
  process.env.TERM_PROGRAM = 'WarpTerminal';
  const warp = terminalApps().find((t) => t.id === 'warp')!;
  assert.equal(pickTerminal(), warp.installed ? 'warp' : 'terminal', 'not installed: Terminal');
  assert.equal(pickTerminal('nonsense'), warp.installed ? 'warp' : 'terminal');
  assert.equal(warp.runs, false, 'Warp gets the command on the clipboard');
  delete process.env.TERM_PROGRAM;
});

test('settings: saved privately, junk ignored', () => {
  assert.deepEqual(loadSettings(), {});
  saveSettings({ terminal: 'iterm' });
  assert.equal(loadSettings().terminal, 'iterm');
  const f = path.join(home, '.airecall', 'settings.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  fs.writeFileSync(f, JSON.stringify({ terminal: '../../evil' }));
  assert.equal(loadSettings().terminal, undefined);
  saveSettings({ terminal: undefined });
  assert.equal(loadSettings().terminal, undefined);
});

test('cwdMark: OSC 7 names the folder, percent-encoded so nothing in the path can end the sequence', () => {
  const m = cwdMark('/Users/x/my proj/\u00fc\x07\x1b]0;evil', 'Host.local');
  assert.equal(m, '\x1b]7;file://Host.local/Users/x/my%20proj/%C3%BC%07%1B%5D0%3Bevil\x07');
  assert.equal(/[\x00-\x1f]/.test(m.slice(2, -1)), false, 'only the opening ESC and the closing BEL are control bytes');
});
