// End to end: the collab flows (share, join, edit, regenerate, folders, TURN)
// across the three dev vaults, driven by the Obsidian CLI. CHECKLIST.md holds
// what this cannot check. Usage: npm run e2e, or
// E2E_ONLY=relay npm run e2e for the steps whose name contains 'relay'.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const OBSIDIAN = '/Applications/Obsidian.app/Contents/MacOS/obsidian';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Vault names are the folder names.
const VAULTS = {
  a: { name: 'one', dir: join(ROOT, 'test-vaults/one') },
  b: { name: 'two', dir: join(ROOT, 'test-vaults/two') },
  c: { name: 'three', dir: join(ROOT, 'test-vaults/three') },
};
const ALL = Object.keys(VAULTS);

// Puts the built plugin into a vault, as relative symlinks to the build,
// and enables it. Reloading then picks up every build.
function installPlugin(dir) {
  const plugin = join(dir, '.obsidian/plugins/collab');
  mkdirSync(plugin, { recursive: true });
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    const target = join(plugin, file);
    if (!existsSync(target)) symlinkSync(relative(plugin, join(ROOT, file)), target);
  }
  const enabled = join(dir, '.obsidian/community-plugins.json');
  const list = existsSync(enabled) ? JSON.parse(readFileSync(enabled, 'utf8')) : [];
  if (!list.includes('collab')) writeFileSync(enabled, JSON.stringify([...list, 'collab'], null, 2) + '\n');
}
const PLUGIN = "app.plugins.plugins['collab']";
const PREFIX = 'Check';

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cli(...args) {
  return execFileSync(OBSIDIAN, args, { encoding: 'utf8' }).trim();
}

// Whether Obsidian has this vault open. Addressing a closed vault makes
// Obsidian open it, with an empty reply the first time.
function isOpen(vault) {
  try {
    return cli(`vault=${VAULTS[vault].name}`, 'eval', 'code=app.workspace.layoutReady') === '=> true';
  } catch {
    return false;
  }
}

// Opens the vaults Obsidian does not have open, one at a time, and remembers
// them so they can be closed again at the end. Obsidian must be running and
// must have seen each vault once.
const opened = [];
async function openVaults() {
  for (const [key, v] of Object.entries(VAULTS)) {
    if (isOpen(key)) continue;
    opened.push(key);
    const started = Date.now();
    while (!isOpen(key)) {
      if (Date.now() - started > 10000) execFileSync('open', [`obsidian://open?path=${v.dir}`]);
      if (Date.now() - started > 30000) throw new Error(`vault ${v.name} did not open. Open test-vaults/${v.name} in Obsidian once.`);
      await sleep(1000);
    }
  }
}

function closeVaults() {
  for (const key of opened) {
    try {
      // From the main process side, and only after the CLI's own connection
      // to the window is gone, or the close is ignored.
      run(key, `setTimeout(() => require('@electron/remote').getCurrentWindow().close(), 2000); 'closing'`);
    } catch {
      /* already gone */
    }
  }
}

// Synchronous eval; returns the printed result.
function run(vault, code) {
  const out = cli(`vault=${VAULTS[vault].name}`, 'eval', `code=${code}`);
  if (out === '=>' || out === '(no output)') return '';
  return out.startsWith('=> ') ? out.slice(3) : out;
}

// Async eval: runs the body in an async function and polls for its result.
async function runAsync(vault, body, timeout = 60000) {
  const slot = `__check_${Math.random().toString(36).slice(2)}`;
  run(
    vault,
    `window.${slot}=null; (async()=>{try{const v=await (async()=>{${body}})(); window.${slot}=JSON.stringify(v===undefined?null:v);}catch(e){window.${slot}='ERR '+String(e.stack||e)}})(); 'started'`,
  );
  const started = Date.now();
  while (Date.now() - started < timeout) {
    await sleep(500);
    const out = run(vault, `window.${slot}`);
    if (out && out !== 'null' && out !== 'undefined') {
      if (out.startsWith('ERR ')) throw new Error(`${vault}: ${out.slice(4)}`);
      return JSON.parse(out);
    }
  }
  throw new Error(`${vault}: timed out waiting for eval`);
}

async function until(what, test, timeout = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await test()) return;
    await sleep(1000);
  }
  throw new Error(`timed out: ${what}; ${ALL.map((v) => `${v}=${JSON.stringify(collabs(v))}`).join(' ')}`);
}

// E2E_ONLY=<text> runs only the steps whose name contains it.
async function step(name, fn) {
  if (process.env.E2E_ONLY && !name.includes(process.env.E2E_ONLY)) return;
  try {
    await fn();
    results.push(['ok', name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push(['FAIL', name]);
    console.log(`FAIL ${name}\n     ${String(e.message || e).split('\n')[0]}`);
    for (const vault of ALL) {
      const text = await runAsync(vault, `return await ${PLUGIN}.diagnostics();`, 60000).catch((err) => `diagnostics failed: ${err.message}`);
      console.log(`     diagnostics ${vault}:\n     ${text.replace(/\n/g, '\n     ')}`);
    }
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const file = (vault, rel) => join(VAULTS[vault].dir, rel);
const stateDir = (vault) => join(VAULTS[vault].dir, '.obsidian/plugins/collab/state');
const status = (vault) => run(vault, `[...document.querySelectorAll('.status-bar-item')].map(e=>e.textContent.trim()).find(t=>t.includes('connected'))`);
const collabs = (vault) => JSON.parse(run(vault, `JSON.stringify([...${PLUGIN}.collabs.values()].map(c=>({id:c.id, path:c.path, peers:c.peers, hasState:c.hasState, docs:[...c.docs.keys()]})))`));
const urlOf = (vault, path) => run(vault, `${PLUGIN}.constructor && app.metadataCache.getFileCache(app.vault.getFileByPath(${JSON.stringify(path)}))?.frontmatter?.['collab-url'] || ''`);

function parseInvite(url) {
  const params = {};
  for (const pair of url.split('?')[1].split('&')) {
    const [k, v] = pair.split('=');
    params[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  const invite = { relays: params.s.split(',').map(decodeURIComponent), id: params.i, secret: params.k };
  if (params.d !== undefined) invite.folder = params.d;
  else invite.file = params.f;
  return invite;
}

const joinIn = (vault, invite) => runAsync(vault, `await ${PLUGIN}.join(${JSON.stringify(invite)}, true); return 'joined';`, 90000);
const connectFileIn = async (vault, path) => {
  await openIn(vault, path);
  await joinIn(vault, parseInvite(urlOf(vault, path)));
};
const typeIn = (vault, text) => run(vault, `const e=app.workspace.activeEditor.editor; e.replaceRange(${JSON.stringify(text)}, {line:e.lastLine(), ch:e.getLine(e.lastLine()).length}); 'typed'`);
const editorText = (vault) => run(vault, `app.workspace.activeEditor?.editor?.getValue() ?? ''`);
const openIn = (vault, path) => runAsync(vault, `await app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(path)})); return 'open';`);
const disconnectAll = (vault) => runAsync(vault, `await ${PLUGIN}.disconnectAll(); return 'done';`);
// Electron refuses a TURN server on a loopback address, so the local one is
// reached by the machine's LAN address.
const LAN = Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address;
// Goes through the TURN fields in settings: removes saved credentials, then
// fills in the local server when on.
const TURN_FIELDS = { Server: `turn:${LAN}:3479`, Username: 'collab', Password: 'collab' };
const setTurn = (vault, on) =>
  runAsync(
    vault,
    `const p=${PLUGIN}; p.settings.turn={disabled:false, always:${on}}; await p.saveSettings();
    app.setting.open(); app.setting.openTabById('collab');
    const el=app.setting.activeTab.containerEl, tick=()=>new Promise((r)=>setTimeout(r,100));
    const button=(t)=>[...el.querySelectorAll('button')].find((b)=>b.textContent===t);
    const input=(n)=>[...el.querySelectorAll('.setting-item')].find((i)=>i.querySelector('.setting-item-name')?.textContent===n).querySelector('input');
    await tick(); button('Remove')?.click(); await tick();
    if (${on}) {
      for (const [n, v] of Object.entries(${JSON.stringify(TURN_FIELDS)})) { const i=input(n); i.value=v; i.dispatchEvent(new Event('input')); }
      button('Save').click(); await tick();
    }
    const saved=!!button('Edit'); app.setting.close();
    if (saved !== ${on}) throw new Error('TURN credentials saved=' + saved);
    return 'set';`,
    10000,
  );
const errorsBefore = cli('dev:errors');

async function cleanup() {
  for (const vault of ALL) {
    run(vault, `document.querySelector('.modal-close-button')?.click(); 'closed'`);
    await disconnectAll(vault).catch(() => {});
    await runAsync(
      vault,
      `for (const f of app.vault.getMarkdownFiles()) { if (f.basename.startsWith(${JSON.stringify(PREFIX)}) && ${PLUGIN}.collabOf(f.path)===undefined && f.name!=='collab.md') { const u=app.metadataCache.getFileCache(f)?.frontmatter?.['collab-url']; if (u) await ${PLUGIN}.stopSharingFile(f); } }
       for (const f of app.vault.getMarkdownFiles()) if (f.path.startsWith(${JSON.stringify(PREFIX)})) await app.fileManager.trashFile(f);
       for (const name of [${JSON.stringify(PREFIX + ' folder')}]) { const d=app.vault.getFolderByPath(name); if (d) { const m=app.vault.getFileByPath(name + '/collab.md'); if (m) await ${PLUGIN}.stopSharingFolder(d); await app.fileManager.trashFile(d); } }
       return 'clean';`,
      60000,
    ).catch((e) => console.log(`     cleanup ${vault}: ${e.message}`));
  }
}

if (!existsSync(join(ROOT, 'main.js'))) {
  console.log('no main.js, run npm run build first');
  process.exit(1);
}
console.log(`collab e2e against test-vaults ${Object.values(VAULTS).map((v) => v.name).join(', ')}`);
// A local STUN and TURN server for the relay step, killed at the end.
const turn = spawn(process.execPath, ['test/turn-server.mjs'], { stdio: 'ignore', detached: true });
const stopTurn = () => {
  try {
    if (turn.pid) process.kill(-turn.pid, 'SIGTERM');
  } catch {
    /* gone */
  }
};
process.on('exit', stopTurn);
// A run that dies must still leave the vaults as it found them, or the
// next run and any manual testing start with stray collabs and notes.
let dying = false;
async function die(code, message) {
  if (dying) return;
  dying = true;
  if (message) console.log(message);
  await cleanup().catch((e) => console.log(`     cleanup failed: ${e.message}`));
  stopTurn();
  closeVaults();
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void die(130));
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (err) => void die(1, `FAIL ${String(err?.stack || err).split('\n')[0]}`));
}
await openVaults();
for (const [key, v] of Object.entries(VAULTS)) {
  installPlugin(v.dir);
  // A vault opened before the plugin folder existed, or in restricted mode,
  // needs Obsidian to rescan and enable it.
  await runAsync(key, `if (!app.plugins.isEnabled()) await app.plugins.setEnable(true); await app.plugins.loadManifests(); if (!app.plugins.plugins['collab']) await app.plugins.enablePluginAndSave('collab'); return !!app.plugins.plugins['collab'];`, 30000);
}
// Leftover settings must not shape the run.
for (const vault of ALL) await setTurn(vault, false);

await cleanup();
for (const vault of ALL) cli(`vault=${VAULTS[vault].name}`, 'plugin:reload', 'id=collab');
// The plugin reports a note it could not sync with console.error, which
// dev:errors does not see. The hook stays in the window across runs.
for (const vault of ALL) {
  run(vault, `window.__collabErrors=[]; if (!window.__collabHooked) { window.__collabHooked=true; const e=console.error; console.error=(...a)=>{ if (String(a[0]).startsWith('collab:')) window.__collabErrors.push(a.map(String).join(' ')); e(...a); }; } 'hooked'`);
}
await sleep(1500);

await step('status bar starts at 0 connected', async () => {
  for (const vault of ALL) assert(status(vault) === '0 connected', `${vault}: ${status(vault)}`);
});

let url = '';
const FILE = `${PREFIX} file.md`;
await step('share a file in a', async () => {
  await runAsync('a', `const f=await app.vault.create(${JSON.stringify(FILE)}, 'first line\\n'); await app.workspace.getLeaf(false).openFile(f); await ${PLUGIN}.shareFile(f); return 'shared';`);
  url = urlOf('a', FILE);
  assert(url.startsWith('obsidian://collab?'), `no url in property: ${url}`);
  assert(collabs('a').length === 1, 'not connected');
  await until('state file in a', () => existsSync(join(stateDir('a'), `${parseInvite(url).id}.yjs`)), 10000);
  assert(status('a').startsWith('1 connected'), status('a'));
});

let guestFile = '';
await step('join the file from b by url', async () => {
  await joinIn('b', parseInvite(url));
  const c = collabs('b');
  assert(c.length === 1, 'b not connected');
  guestFile = c[0].docs[0];
  assert(guestFile.startsWith(PREFIX), `guest file ${guestFile}`);
  await until('b has the content', () => editorText('b').includes('first line'), 20000);
  await until('peers on both sides', () => collabs('a')[0]?.peers === 1 && collabs('b')[0]?.peers === 1, 20000);
});

await step('peers see each other by name', async () => {
  const setName = (vault, name) => run(vault, `const p=${PLUGIN}; const was=p.settings.name; p.settings.name=${JSON.stringify(name)}; p.saveSettings(); was`);
  const others = (vault) => run(vault, `[...${PLUGIN}.collabs.values()][0].others().map(o=>o.name).join()`);
  const was = { a: setName('a', 'Ana'), b: setName('b', 'Bea') };
  try {
    await until('names on both sides', () => others('a') === 'Bea' && others('b') === 'Ana', 15000);
  } finally {
    for (const vault of ['a', 'b']) setName(vault, was[vault]);
  }
});

await step('edits flow both ways and reach disk', async () => {
  typeIn('a', ' +a');
  await until('b sees +a', () => editorText('b').includes('+a'), 15000);
  typeIn('b', ' +b');
  await until('a sees +b', () => editorText('a').includes('+b'), 15000);
  await until('disk on both', () => readFileSync(file('a', FILE), 'utf8').includes('+b') && readFileSync(file('b', guestFile), 'utf8').includes('+b'), 15000);
});

// The old URL stops working and b takes the new one by pasting it. b's
// property follows through sync, since the frontmatter is shared text.
await step('regenerate the file URL in a, b updates by url', async () => {
  const old = parseInvite(url);
  await runAsync('a', `await ${PLUGIN}.regenerateFile(app.vault.getFileByPath(${JSON.stringify(FILE)}), ${JSON.stringify(old)}, true); return 'ok';`, 90000);
  await until('new url in a', () => urlOf('a', FILE) && urlOf('a', FILE) !== url, 10000);
  url = urlOf('a', FILE);
  const fresh = parseInvite(url);
  assert(fresh.id === old.id && fresh.secret !== old.secret, `id or secret wrong: ${url}`);
  await until('a lost b', () => collabs('a')[0]?.peers === 0, 15000);
  // Apart now, both keep editing. Nothing may be lost when b comes over.
  typeIn('a', ' +a-apart');
  typeIn('b', ' +b-apart');
  // In the frontmatter, as in a freshly opened note. With properties shown,
  // Obsidian drops edits there that do not skip its filters.
  run('b', `app.workspace.activeEditor.editor.setCursor({line:0, ch:0}); 'start'`);
  await sleep(1000);
  await joinIn('b', fresh);
  await until('peers on both sides', () => collabs('a')[0]?.peers === 1 && collabs('b')[0]?.peers === 1, 30000);
  await until('b has the new url', () => urlOf('b', guestFile) === url, 30000).catch((e) => {
    throw new Error(`${e.message}; a text: ${JSON.stringify(editorText('a'))}; b text: ${JSON.stringify(editorText('b'))}`);
  });
  await until('both merged', () => ['a', 'b'].every((v) => ['+a', '+b', '+a-apart', '+b-apart'].every((t) => editorText(v).includes(t))), 15000);
  assert(collabs('b')[0]?.hasState === true, 'b lost its state');
  assert(editorText('b').split('collab-url').length === 2, `property doubled: ${editorText('b').slice(0, 300)}`);
  typeIn('a', ' +new');
  await until('b sees +new', () => editorText('b').includes('+new'), 15000);
});

await step('a third peer joins, everyone syncs, then it leaves', async () => {
  await joinIn('c', parseInvite(url));
  const cFile = collabs('c')[0]?.docs[0];
  assert(cFile, 'c not connected');
  await until('everyone has two peers', () => ALL.every((v) => collabs(v)[0]?.peers === 2), 30000);
  await until('c has the content', () => editorText('c').includes('+b'), 15000);
  typeIn('c', ' +c');
  await until('a and b see +c', () => editorText('a').includes('+c') && editorText('b').includes('+c'), 15000);
  typeIn('a', ' +a2');
  await until('b and c see +a2', () => editorText('b').includes('+a2') && editorText('c').includes('+a2'), 15000);
  const same = (v) => editorText(v).replace(/\s+$/, '');
  assert(same('a') === same('b') && same('b') === same('c'), 'texts differ');
  await disconnectAll('c');
  await until('a and b back to one peer', () => collabs('a')[0]?.peers === 1 && collabs('b')[0]?.peers === 1, 15000);
});

await step('disconnect b, edit apart, reconnect and merge', async () => {
  await disconnectAll('b');
  await until('a sees b leave', () => collabs('a')[0]?.peers === 0, 15000);
  typeIn('a', ' +away');
  const path = file('b', guestFile);
  writeFileSync(path, readFileSync(path, 'utf8').replace('first line', 'offline: first line'));
  await sleep(2000);
  await connectFileIn('b', guestFile);
  await until('both merged', () => {
    const a = editorText('a');
    const b = editorText('b');
    return a.includes('+away') && a.includes('offline:') && b.includes('+away') && b.includes('offline:');
  }, 30000);
});

// With no tab on the note anywhere, both go quiet, which drops the
// connection. Opening it again on one side brings the other back.
await step('closing the note on both sides goes quiet, opening it connects again', async () => {
  const passive = (v) => run(v, `[...${PLUGIN}.collabs.values()][0].provider.passive`);
  for (const v of ['a', 'b']) run(v, `app.workspace.getLeavesOfType('markdown').forEach((l) => l.detach()); 'closed'`);
  await until('both passive', () => passive('a') === 'true' && passive('b') === 'true', 5000);
  await until('apart', () => collabs('a')[0]?.peers === 0 && collabs('b')[0]?.peers === 0, 60000);
  await openIn('a', FILE);
  await until('peers again', () => collabs('a')[0]?.peers === 1 && collabs('b')[0]?.peers === 1, 30000);
  assert(passive('b') === 'true', 'b woke up active');
});

await step('stop sharing on b removes property and state', async () => {
  const id = parseInvite(url).id;
  await runAsync('b', `await ${PLUGIN}.stopSharingFile(app.vault.getFileByPath(${JSON.stringify(guestFile)})); return 'stopped';`);
  await until('property gone', () => !readFileSync(file('b', guestFile), 'utf8').includes('collab-url'), 10000);
  assert(!existsSync(join(stateDir('b'), `${id}.yjs`)), 'state file still there');
  assert(collabs('b').length === 0, 'still connected');
});

await disconnectAll('a');

const FOLDER = `${PREFIX} folder`;
let folderUrl = '';
await step('share a folder with nested notes in a', async () => {
  await runAsync('a', `await app.vault.createFolder(${JSON.stringify(FOLDER)}); await app.vault.createFolder(${JSON.stringify(FOLDER + '/sub')}); await app.vault.create(${JSON.stringify(FOLDER + '/One.md')}, 'one [[Two]]\\n'); await app.vault.create(${JSON.stringify(FOLDER + '/sub/Two.md')}, 'two\\n'); await app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(FOLDER + '/One.md')})); await ${PLUGIN}.shareFolder(app.vault.getFolderByPath(${JSON.stringify(FOLDER)})); return 'shared';`);
  folderUrl = urlOf('a', `${FOLDER}/collab.md`);
  assert(parseInvite(folderUrl).folder === FOLDER, `folder url ${folderUrl}`);
  assert(collabs('a')[0]?.docs.length === 2, `docs ${JSON.stringify(collabs('a'))}`);
});

await step('join the folder from b', async () => {
  await joinIn('b', parseInvite(folderUrl));
  await until('files created in b', () => existsSync(file('b', `${FOLDER}/One.md`)) && existsSync(file('b', `${FOLDER}/sub/Two.md`)), 30000);
  assert(readFileSync(file('b', `${FOLDER}/One.md`), 'utf8').includes('one [[Two]]'), 'content missing');
});

await step('create, rename, delete and edit propagate', async () => {
  await runAsync('a', `await app.vault.create(${JSON.stringify(FOLDER + '/New.md')}, 'new\\n'); return 'ok';`);
  await until('New.md in b', () => existsSync(file('b', `${FOLDER}/New.md`)), 15000);
  // vault.rename, not fileManager.renameFile: the latter may prompt about links.
  await runAsync('b', `await app.vault.rename(app.vault.getFileByPath(${JSON.stringify(FOLDER + '/sub/Two.md')}), ${JSON.stringify(FOLDER + '/sub/Renamed.md')}); return 'ok';`);
  await until('Renamed.md in a', () => existsSync(file('a', `${FOLDER}/sub/Renamed.md`)) && !existsSync(file('a', `${FOLDER}/sub/Two.md`)), 15000);
  await runAsync('a', `await app.fileManager.trashFile(app.vault.getFileByPath(${JSON.stringify(FOLDER + '/New.md')})); return 'ok';`);
  await until('New.md gone in b', () => !existsSync(file('b', `${FOLDER}/New.md`)), 15000);
  await openIn('b', `${FOLDER}/One.md`);
  typeIn('b', ' +b');
  await until('edit in a', () => readFileSync(file('a', `${FOLDER}/One.md`), 'utf8').includes('+b'), 15000);
});

await step('regenerate the folder URL in a, b updates by url', async () => {
  const old = parseInvite(folderUrl);
  await runAsync('a', `await ${PLUGIN}.regenerateFolder(app.vault.getFolderByPath(${JSON.stringify(FOLDER)}), ${JSON.stringify(old)}, true); return 'ok';`, 90000);
  await until('new url in a', () => urlOf('a', `${FOLDER}/collab.md`) && urlOf('a', `${FOLDER}/collab.md`) !== folderUrl, 10000);
  folderUrl = urlOf('a', `${FOLDER}/collab.md`);
  const fresh = parseInvite(folderUrl);
  assert(fresh.id === old.id && fresh.secret !== old.secret, `id or secret wrong: ${folderUrl}`);
  const mine = (v) => collabs(v).find((c) => c.id === fresh.id);
  await until('a lost b', () => mine('a')?.peers === 0, 15000);
  await openIn('b', `${FOLDER}/One.md`);
  typeIn('b', ' +b-apart');
  await openIn('a', `${FOLDER}/sub/Renamed.md`);
  typeIn('a', ' +a-apart');
  await sleep(1000);
  await joinIn('b', fresh);
  await until('peers on both sides', () => mine('a')?.peers === 1 && mine('b')?.peers === 1, 30000);
  await until('b has the new url', () => urlOf('b', `${FOLDER}/collab.md`) === folderUrl, 10000);
  await until('both merged', () => readFileSync(file('a', `${FOLDER}/One.md`), 'utf8').includes('+b-apart') && readFileSync(file('b', `${FOLDER}/sub/Renamed.md`), 'utf8').includes('+a-apart'), 15000);
  assert(mine('b')?.hasState === true, 'b lost its state');
  assert(mine('b')?.docs.length === 2, `docs ${JSON.stringify(mine('b'))}`);
});

await step('reconnect folder from state and stop sharing', async () => {
  await disconnectAll('b');
  for (const v of ['a', 'b']) run(v, `window.__warns=[]; const w=console.warn; console.warn=(...a)=>{window.__warns.push(new Date().toISOString().slice(11,19)+' '+a.map(String).join(' ')); w(...a)}; 'hooked'`);
  const started = Date.now();
  await connectFileIn('b', `${FOLDER}/collab.md`);
  assert(collabs('b')[0]?.hasState === true, 'no state on reconnect');
  await until('peers again', () => collabs('b')[0]?.peers === 1, 60000);
  console.log(`     reconnect took ${((Date.now() - started) / 1000).toFixed(1)}s`);
  for (const v of ['a', 'b']) {
    const warns = run(v, `window.__warns.join('\\n')`);
    if (warns) console.log(`     warnings in ${v}:\n     ${warns.replace(/\n/g, '\n     ')}`);
  }
  await runAsync('b', `await ${PLUGIN}.stopSharingFolder(app.vault.getFolderByPath(${JSON.stringify(FOLDER)})); return 'ok';`);
  await until('marker gone in b', () => !existsSync(file('b', `${FOLDER}/collab.md`)), 10000);
  assert(existsSync(file('b', `${FOLDER}/One.md`)), 'notes should stay');
});

const RELAY_FILE = `${PREFIX} relay.md`;
await step('b connects through TURN with Always relay', async () => {
  assert(LAN, 'no LAN address, the relay step needs a network interface');
  await setTurn('b', true);
  // Trystero reuses an idle connection to a known peer across rooms, so a
  // fresh plugin instance is needed for the policy to apply.
  cli(`vault=${VAULTS.b.name}`, 'plugin:reload', 'id=collab');
  await sleep(1500);
  try {
    await runAsync('a', `const f=await app.vault.create(${JSON.stringify(RELAY_FILE)}, 'relayed\\n'); await app.workspace.getLeaf(false).openFile(f); await ${PLUGIN}.shareFile(f); return 'shared';`);
    const relayUrl = urlOf('a', RELAY_FILE);
    const id = parseInvite(relayUrl).id;
    const mine = (v) => collabs(v).find((c) => c.id === id);
    await joinIn('b', parseInvite(relayUrl));
    await until('peers on both sides', () => mine('a')?.peers === 1 && mine('b')?.peers === 1, 30000);
    const paths = await runAsync('b', `return await ${PLUGIN}.collabs.get(${JSON.stringify(id)}).paths();`);
    assert(JSON.stringify(paths) === '["relay"]', `b path ${JSON.stringify(paths)}`);
    typeIn('a', ' +relay');
    await until('b sees the edit via relay', () => editorText('b').includes('+relay'), 15000);
  } finally {
    await setTurn('b', false);
  }
});

await step('no plugin errors', async () => {
  const after = cli('dev:errors');
  const fresh = after.replace(errorsBefore, '');
  assert(!/plugin:collab\b/.test(fresh), `new errors:\n${fresh.slice(0, 500)}`);
  for (const vault of ALL) {
    const logged = run(vault, `window.__collabErrors.join('\\n')`);
    assert(!logged, `${vault} logged:\n${logged.slice(0, 500)}`);
  }
});

await cleanup();
closeVaults();
const failed = results.filter(([r]) => r === 'FAIL').length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
