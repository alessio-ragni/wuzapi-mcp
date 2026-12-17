/**
 * A small command line for scripts on the same machine, run inside the container:
 *
 *   docker compose exec wuzapi-mcp node src/cli.ts send --to <jid> --text "…"
 *   docker compose exec wuzapi-mcp node src/cli.ts reactions --message <id> [--chat <jid>]
 *   docker compose exec wuzapi-mcp node src/cli.ts messages --chat <jid> [--after <unix>] [--limit 50]
 *   docker compose exec wuzapi-mcp node src/cli.ts key-add --name <agent>      (hosted mode)
 *   docker compose exec wuzapi-mcp node src/cli.ts key-list
 *   docker compose exec wuzapi-mcp node src/cli.ts key-revoke --name <agent>
 *
 * It reads the same configuration and archive as the server, needs no login (whoever can run
 * `docker exec` already owns the machine) and prints JSON. Started as root, it first becomes the
 * owner of the data folder, so the archive's files keep the server's owner.
 */
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Archive } from './archive/archive.ts';
import { loadConfig } from './config.ts';
import { AuthStore } from './http/auth/store.ts';
import { ownSender } from './ingest/webhook.ts';
import { toJid } from './tools/read.ts';
import { Wuzapi } from './wuzapi/client.ts';

const USAGE = `usage:
  node src/cli.ts send --to <number|jid> --text <text>
  node src/cli.ts reactions --message <id> [--chat <number|jid>]
  node src/cli.ts messages --chat <number|jid> [--after <unix seconds>] [--limit <n>]
  node src/cli.ts key-add --name <agent>
  node src/cli.ts key-list
  node src/cli.ts key-revoke --name <agent>`;

const hostedOnly = (): never => {
  throw new Error('Agent keys are for hosted mode: without OWNER_PASSPHRASE the server asks for no login.');
};

export async function run(argv: string[], archive: Archive, wuzapi: () => Wuzapi, auth: () => AuthStore = hostedOnly): Promise<unknown> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      to: { type: 'string' },
      text: { type: 'string' },
      message: { type: 'string' },
      chat: { type: 'string' },
      after: { type: 'string' },
      limit: { type: 'string' },
      name: { type: 'string' },
    },
    strict: true,
  });
  const me = archive.accountJid();

  switch (command) {
    case 'send': {
      if (!values.to || !values.text) throw new Error(USAGE);
      const to = toJid(values.to);
      const r = await wuzapi().sendText(to, values.text);
      const ts = r.Timestamp > 1e12 ? Math.floor(r.Timestamp / 1000) : r.Timestamp || Math.floor(Date.now() / 1000);
      // WhatsApp sends no event back to the device that sent it: file it, as send_message does.
      const m = archive.canonical(
        ownSender({ chatJid: to, id: r.Id, senderJid: 'me', senderName: null, fromMe: true, timestamp: ts, type: 'text', text: values.text, quotedId: null, media: null }, me),
      );
      archive.addMessage(m);
      return { id: r.Id, chat: m.chatJid, timestamp: ts };
    }
    case 'reactions': {
      if (!values.message) throw new Error(USAGE);
      const chat = values.chat ? archive.resolveJid(toJid(values.chat)) : undefined;
      return archive.reactionsFor(values.message, chat).map((r) => ({
        reactor: r.reactorJid,
        me: r.reactorJid === 'me' || r.reactorJid === me,
        emoji: r.emoji,
        timestamp: r.timestamp,
      }));
    }
    case 'messages': {
      if (!values.chat) throw new Error(USAGE);
      const limit = values.limit ? Number(values.limit) : 50;
      const after = values.after ? Number(values.after) : undefined;
      if (!Number.isInteger(limit) || limit < 1 || (after !== undefined && !Number.isFinite(after))) throw new Error(USAGE);
      return archive
        .listMessages({ chatJid: archive.resolveJid(toJid(values.chat)), after, limit, offset: 0 })
        .reverse()
        .map((m) => ({ id: m.id, sender: m.senderJid, fromMe: m.fromMe, timestamp: m.timestamp, type: m.type, text: m.text, quotedId: m.quotedId }));
    }
    case 'key-add': {
      if (!values.name) throw new Error(USAGE);
      return auth().addKey(values.name);
    }
    case 'key-list':
      return auth().listKeys();
    case 'key-revoke': {
      if (!values.name) throw new Error(USAGE);
      if (!auth().revokeKey(values.name)) throw new Error(`There is no key named "${values.name}".`);
      return { revoked: values.name.trim() };
    }
    default:
      throw new Error(USAGE);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const config = loadConfig();
    // `docker exec` runs as root; the archive belongs to whoever the server runs as. Become that user
    // first, so the archive's files never change owner and SQLite can write to them.
    if (process.getuid?.() === 0 && process.setuid && process.setgid) {
      const owner = statSync(config.DATA_DIR);
      if (owner.uid !== 0) (process.setgid(owner.gid), process.setuid(owner.uid));
    }
    const archive = new Archive(join(config.DATA_DIR, 'archive.db'));
    const out = await run(
      process.argv.slice(2),
      archive,
      () => new Wuzapi(config.WUZAPI_URL, config.WUZAPI_USER_TOKEN, config.WUZAPI_ADMIN_TOKEN),
      () => (config.hosted ? new AuthStore(join(config.DATA_DIR, 'auth.db')) : hostedOnly()),
    );
    archive.close();
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
