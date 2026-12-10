// Starts the fake GitHub for tests written in another language (MiniVault v2's Rust tests in
// src-tauri/core/tests), so both versions are tested against the same server.
//
//   node test/serve-fakes.ts <folder>
//
// Prints one line of JSON with the URL, then takes one JSON command per line on stdin and
// answers each with a line of JSON:
//   {"cmd":"approve","userCode":"ABCD-1001","login":"anna"}   {"cmd":"deny","userCode":"..."}
//   {"cmd":"set","slowDownOnce":true}   {"cmd":"set","rulesetsNeedPlan":true}
//   {"cmd":"hide","repo":"anna/x"}   {"cmd":"uninstall","account":"team"}   {"cmd":"reset"}
// Users: anna (1), bertil (2); organization: team. Stops when stdin closes.
import path from 'node:path';
import readline from 'node:readline';
import { startFakeGitHub } from './fake-github.ts';

const folder = process.argv[2];
if (!folder) throw new Error('usage: node test/serve-fakes.ts <folder>');
const gh = await startFakeGitHub({
  reposDir: path.join(folder, 'repos'),
  users: [
    { id: 1, login: 'anna', name: 'Anna Andersson' },
    { id: 2, login: 'bertil', name: 'Bertil Berg' },
  ],
  orgs: ['team'],
});
console.log(JSON.stringify({ github: gh.url }));

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const c = JSON.parse(line);
    if (c.cmd === 'approve') gh.approve(c.userCode, c.login);
    else if (c.cmd === 'deny') gh.deny(c.userCode);
    else if (c.cmd === 'set') {
      if ('slowDownOnce' in c) gh.slowDownOnce = Boolean(c.slowDownOnce);
      if ('rulesetsNeedPlan' in c) gh.rulesetsNeedPlan = Boolean(c.rulesetsNeedPlan);
    } else if (c.cmd === 'hide') gh.hidden.add(c.repo);
    else if (c.cmd === 'uninstall') gh.uninstalled.add(c.account);
    else if (c.cmd === 'reset') {
      gh.hidden.clear();
      gh.uninstalled.clear();
    } else throw new Error(`unknown command ${c.cmd}`);
    console.log(JSON.stringify({ ok: true }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e) }));
  }
});
rl.on('close', () => void gh.close().then(() => process.exit(0)));
