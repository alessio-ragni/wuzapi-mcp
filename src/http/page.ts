/** The "Agent keys" section. Its own requests, so the two-second refresh never hides a new key. */
const KEYS_SCRIPT = `
async function callKeys(method, body) {
  const res = await fetch('/api/keys', method === 'GET' ? { cache: 'no-store' } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (res.status === 401) { location.reload(); throw new Error('Sign in again.'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'That did not work.');
  return data;
}
function keyError(err) {
  $('keyerror').textContent = err ? err.message : '';
  $('keyerror').classList.toggle('hidden', !err);
}
function hideKey() {
  $('newkey').classList.add('hidden');
  $('newkeyvalue').textContent = '';
}
async function loadKeys() {
  const { keys } = await callKeys('GET');
  $('keys').replaceChildren(...keys.map((k) => {
    const item = document.createElement('li');
    const text = document.createElement('div');
    const dates = document.createElement('small');
    text.textContent = k.name;
    dates.textContent = 'Created ' + fmt(k.created) + ' · ' + (k.lastUsed ? 'last used ' + fmt(k.lastUsed) : 'never used');
    text.append(dates);
    const revoke = document.createElement('button');
    revoke.className = 'danger';
    revoke.textContent = 'Revoke';
    revoke.setAttribute('aria-label', 'Revoke the key of ' + k.name);
    revoke.addEventListener('click', async () => {
      if (!confirm('Revoke the key of ' + k.name + '? That agent loses access at once.')) return;
      try {
        await callKeys('DELETE', { name: k.name });
        if ($('newkeyname').textContent === k.name) hideKey();
        keyError();
        await loadKeys();
      } catch (err) { keyError(err); }
    });
    item.append(text, revoke);
    return item;
  }));
}
$('keyform').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const made = await callKeys('POST', { name: $('keyname').value });
    $('newkeyname').textContent = made.name;
    $('newkeyvalue').textContent = made.key;
    $('copykey').textContent = 'Copy';
    $('newkey').classList.remove('hidden');
    $('keyname').value = '';
    keyError();
    await loadKeys();
  } catch (err) { keyError(err); }
});
$('copykey').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('newkeyvalue').textContent);
    $('copykey').textContent = 'Copied';
  } catch { keyError(new Error('The browser did not allow copying: select the key and copy it by hand.')); }
});
$('hidekey').addEventListener('click', hideKey);
loadKeys().catch(keyError);
setInterval(() => loadKeys().catch(() => {}), 30000);
`;

/** The status page: link state, the QR when not linked, archive numbers, and how to connect Claude. */
export function statusPage(mcpUrl: string, hosted = false): string {
  const addCommand = `claude mcp add --transport http --scope user whatsapp ${mcpUrl}`;
  const connect = hosted
    ? `<h2>Connect your assistant</h2>
    <p>In <b>claude.ai</b> (web or phone): Settings → Connectors → <i>Add custom connector</i>. Name it <i>WhatsApp</i>,
    give it this address, then <i>Connect</i> and sign in with your passphrase. Claude Code shows it on its own once it is there.</p>
    <pre>${mcpUrl}</pre>
    <p class="sub" style="margin:0">Claude Code directly, without the connector: <code>${addCommand}</code></p>`
    : `<h2>Connect Claude Code</h2>
    <p>Run once in a terminal on this machine, then restart Claude Code:</p>
    <pre>${addCommand}</pre>
    <p class="sub" style="margin:0">MCP endpoint: <code>${mcpUrl}</code></p>`;
  const keys = hosted
    ? `<section>
    <h2>Agent keys</h2>
    <p>For an agent that cannot sign in through a browser: give it the address above and a key of its own, sent as
    <code>Authorization: Bearer …</code>. A key opens your whole WhatsApp and does not expire; revoke it here.</p>
    <ul id="keys" class="keys"></ul>
    <form id="keyform" class="row">
      <input id="keyname" aria-label="Agent name" placeholder="Agent name" maxlength="60" required autocomplete="off">
      <button type="submit">Create key</button>
    </form>
    <p id="keyerror" class="bad hidden" role="alert"></p>
    <div id="newkey" class="hidden">
      <p style="margin:12px 0 0">Copy the key for <b id="newkeyname"></b> now: it is not shown again.</p>
      <pre id="newkeyvalue"></pre>
      <button id="copykey" type="button">Copy</button> <button id="hidekey" type="button">Done</button>
    </div>
  </section>`
    : '';
  const signOut = hosted
    ? `<form method="post" action="/logout" style="text-align:center;margin:0 0 16px"><button type="submit">Sign out</button></form>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>wuzapi-mcp</title>
<style>
  :root { --bg:#f6f7f5; --card:#fff; --ink:#1c2321; --muted:#5f6b67; --line:#dfe4e1; --ok:#1f8a4c; --warn:#b26a00; --bad:#b3261e; }
  @media (prefers-color-scheme: dark) { :root { --bg:#121514; --card:#1b201e; --ink:#e7ecea; --muted:#9aa6a1; --line:#2c3431; --ok:#4cc382; --warn:#e0a23b; --bad:#f2827a; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui, -apple-system, sans-serif; }
  main { max-width:760px; margin:0 auto; padding:32px 16px 64px; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin:0 0 24px; }
  section { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px; margin-bottom:16px; }
  h2 { font-size:15px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); margin:0 0 12px; }
  .state { font-size:20px; font-weight:600; }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); }
  #qr { display:block; margin:16px auto 8px; width:280px; height:280px; background:#fff; padding:12px; border-radius:8px; }
  .center { text-align:center; }
  dl { display:grid; grid-template-columns:max-content 1fr; gap:6px 16px; margin:0; }
  dt { color:var(--muted); }
  dd { margin:0; font-variant-numeric:tabular-nums; }
  code, pre { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:14px; }
  pre { background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:12px; white-space:pre; overflow-x:auto; margin:8px 0; }
  button { font:inherit; border-radius:8px; border:1px solid var(--line); background:var(--card); color:var(--ink); padding:8px 14px; cursor:pointer; }
  button.danger { border-color:var(--bad); color:var(--bad); }
  .row { display:flex; gap:8px; flex-wrap:wrap; }
  .row input { flex:1 1 200px; min-width:0; font:inherit; color:var(--ink); background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:8px 12px; }
  .keys { list-style:none; margin:0 0 12px; padding:0; }
  .keys li { display:flex; align-items:center; gap:12px; padding:8px 0; border-bottom:1px solid var(--line); }
  .keys div { flex:1; min-width:0; overflow-wrap:anywhere; }
  .keys small { display:block; color:var(--muted); }
  .hidden { display:none; }
</style>
</head>
<body>
<main>
  <h1>wuzapi-mcp</h1>
  <p class="sub">Your WhatsApp, archived ${hosted ? 'on this server' : 'on this machine'} and available to your assistant.</p>

  <section>
    <h2>WhatsApp</h2>
    <div id="state" class="state">Checking…</div>
    <p id="detail" class="sub" style="margin:4px 0 0"></p>
    <div id="qrbox" class="center hidden">
      <img id="qr" alt="QR code to link WhatsApp">
      <p>WhatsApp → Settings → Linked devices → Link a device</p>
    </div>
    <p id="unlinkbox" class="hidden"><button id="unlink" class="danger">Unlink and delete the archive</button></p>
  </section>

  <section>
    <h2>Archive</h2>
    <dl>
      <dt>Chats</dt><dd id="chats">–</dd>
      <dt>Messages</dt><dd id="messages">–</dd>
      <dt>Contacts</dt><dd id="contacts">–</dd>
      <dt>From</dt><dd id="oldest">–</dd>
      <dt>Latest</dt><dd id="newest">–</dd>
      <dt>History</dt><dd id="backfill">–</dd>
      <dt>Without number</dt><dd id="unresolved">–</dd>
      <dt>Media kept</dt><dd id="media">–</dd>
    </dl>
    <p id="downloads" class="sub hidden"></p>
  </section>

  <section>
    ${connect}
  </section>
  ${keys}
  ${signOut}
  <p id="version" class="sub" style="text-align:center"></p>
</main>
<script>
const $ = (id) => document.getElementById(id);
const fmt = (s) => s ? new Date(s * 1000).toLocaleString() : '–';
const num = (n) => typeof n === 'number' ? n.toLocaleString() : '–';

async function refresh() {
  let s;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (res.status === 401) { location.reload(); return; }
    s = await res.json();
  } catch {
    $('state').textContent = 'wuzapi-mcp is not answering';
    $('state').className = 'state bad';
    return;
  }
  const linked = s.whatsapp.loggedIn;
  $('qrbox').classList.toggle('hidden', linked || !s.whatsapp.qr);
  $('unlinkbox').classList.toggle('hidden', !linked);
  if (!s.whatsapp.reachable) {
    $('state').textContent = 'WuzAPI is not answering';
    $('state').className = 'state bad';
    $('detail').textContent = s.whatsapp.error || '';
  } else if (linked) {
    $('state').textContent = 'Linked';
    $('state').className = 'state ok';
    $('detail').textContent = s.whatsapp.phone ? '+' + s.whatsapp.phone : '';
  } else if (s.whatsapp.qr) {
    $('state').textContent = 'Not linked — scan the QR';
    $('state').className = 'state warn';
    $('detail').textContent = 'The code changes every few seconds; this page follows it.';
    if ($('qr').src !== s.whatsapp.qr) $('qr').src = s.whatsapp.qr;
  } else {
    $('state').textContent = 'Not linked — waiting for a QR…';
    $('state').className = 'state warn';
    $('detail').textContent = '';
  }
  $('chats').textContent = num(s.archive.chats);
  $('messages').textContent = num(s.archive.messages);
  $('contacts').textContent = num(s.archive.contacts);
  $('oldest').textContent = fmt(s.archive.oldest);
  $('newest').textContent = fmt(s.archive.newest);
  $('backfill').textContent = s.backfill;
  $('unresolved').textContent = num(s.archive.unresolved) + ' chats known only by a privacy ID';
  if (s.media) {
    const mb = (s.media.bytes / 1048576).toFixed(s.media.bytes < 10485760 ? 1 : 0);
    $('media').textContent = num(s.media.files) + ' files, ' + mb + ' MB' + (s.media.pending ? ' — ' + num(s.media.pending) + ' being copied' : '');
    $('downloads').textContent = s.media.downloadsProblem ? 'Downloads folder: ' + s.media.downloadsProblem : '';
    $('downloads').classList.toggle('hidden', !s.media.downloadsProblem);
  }
  $('version').textContent = 'wuzapi-mcp ' + s.version;
}

$('unlink').addEventListener('click', async () => {
  if (!confirm('Unlink WhatsApp from this server and delete every archived message?')) return;
  $('unlink').disabled = true;
  await fetch('/api/unlink', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  $('unlink').disabled = false;
  refresh();
});

refresh();
setInterval(refresh, 2000);
${hosted ? KEYS_SCRIPT : ''}
</script>
</body>
</html>`;
}
