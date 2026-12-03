import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type MessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'poll'
  | 'other';

/** What WuzAPI needs to download a message's media later. Stored as JSON. */
export interface MediaRef {
  kind: 'image' | 'video' | 'audio' | 'document' | 'sticker';
  url?: string;
  directPath?: string;
  mediaKey?: string;
  mimetype?: string;
  fileEncSHA256?: string;
  fileSHA256?: string;
  fileLength?: number;
  fileName?: string;
}

export interface ArchivedMessage {
  chatJid: string;
  id: string;
  senderJid: string;
  senderName: string | null;
  fromMe: boolean;
  timestamp: number; // unix seconds
  type: MessageType;
  text: string | null;
  quotedId: string | null;
  media: MediaRef | null;
  /** When the text was last edited by its sender (unix seconds). */
  editedAt?: number | null;
  /** When the sender deleted it for everyone: the content is gone, only this mark is kept. */
  deletedAt?: number | null;
}

/** A media file kept on disk for a message. */
export interface MediaFile {
  chatJid: string;
  id: string;
  file: string;
  mimetype: string;
  size: number;
  savedAt: number;
}

export interface Poll {
  id: string;
  chatJid: string;
  question: string;
  options: string[];
}

/** One person's current choice on a poll. Options are SHA-256 hashes of their text, base64; none means withdrawn. */
export interface Reaction {
  chatJid: string;
  messageId: string;
  reactorJid: string;
  emoji: string;
  timestamp: number;
}

export interface PollVote {
  pollId: string;
  voterJid: string;
  hashes: string[];
  timestamp: number;
}

export interface PollResults {
  poll: Poll;
  options: { option: string; voters: string[] }[];
  /** Voters whose choice matches no known option (the poll was edited, or its text is unknown). */
  unmatched: string[];
  /** When the earliest vote on file was recorded, or null when none is. */
  since: number | null;
}

export interface Chat {
  jid: string;
  name: string | null;
  isGroup: boolean;
  lastMessageAt: number | null;
}

export interface Contact {
  jid: string;
  name: string | null;
  pushName: string | null;
}

interface MessageRow {
  chat_jid: string;
  id: string;
  sender_jid: string;
  sender_name: string | null;
  from_me: number;
  timestamp: number;
  type: MessageType;
  text: string | null;
  quoted_id: string | null;
  media: string | null;
  edited_at: number | null;
  deleted_at: number | null;
}

interface ChatRow {
  jid: string;
  name: string | null;
  is_group: number;
  last_message_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chats (
  jid             TEXT PRIMARY KEY,
  name            TEXT,
  is_group        INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER
);
CREATE TABLE IF NOT EXISTS contacts (
  jid       TEXT PRIMARY KEY,
  name      TEXT,
  push_name TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  rowid       INTEGER PRIMARY KEY,
  chat_jid    TEXT NOT NULL,
  id          TEXT NOT NULL,
  sender_jid  TEXT NOT NULL,
  sender_name TEXT,
  from_me     INTEGER NOT NULL,
  timestamp   INTEGER NOT NULL,
  type        TEXT NOT NULL,
  text        TEXT,
  quoted_id   TEXT,
  media       TEXT,
  UNIQUE (chat_jid, id)
);
-- Phone-number JID → privacy LID, as WuzAPI reports it. lid is NULL when WhatsApp has none on file.
CREATE TABLE IF NOT EXISTS pn_lid (
  pn         TEXT PRIMARY KEY,
  lid        TEXT,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pn_lid_lid ON pn_lid (lid);
CREATE TABLE IF NOT EXISTS polls (
  id       TEXT PRIMARY KEY,
  chat_jid TEXT NOT NULL,
  question TEXT NOT NULL,
  options  TEXT NOT NULL
);
-- The latest vote of each person on each poll; hashes is a JSON array, empty when withdrawn.
CREATE TABLE IF NOT EXISTS poll_votes (
  poll_id   TEXT NOT NULL,
  voter_jid TEXT NOT NULL,
  hashes    TEXT NOT NULL,
  ts        INTEGER NOT NULL,
  PRIMARY KEY (poll_id, voter_jid)
);
-- The latest reaction of each person on each message; a reaction taken back deletes the row.
CREATE TABLE IF NOT EXISTS reactions (
  chat_jid    TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  reactor_jid TEXT NOT NULL,
  emoji       TEXT NOT NULL,
  ts          INTEGER NOT NULL,
  PRIMARY KEY (chat_jid, message_id, reactor_jid)
);
-- Media files kept on disk (DATA_DIR/media), one per message; file is the name inside that folder.
CREATE TABLE IF NOT EXISTS media_files (
  chat_jid TEXT NOT NULL,
  id       TEXT NOT NULL,
  file     TEXT NOT NULL,
  mimetype TEXT NOT NULL,
  size     INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (chat_jid, id)
);
CREATE INDEX IF NOT EXISTS messages_chat_time ON messages (chat_jid, timestamp);
CREATE INDEX IF NOT EXISTS messages_time ON messages (timestamp);
CREATE INDEX IF NOT EXISTS messages_id ON messages (id);
CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender_jid);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5 (
  text, content = 'messages', content_rowid = 'rowid',
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
  INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
END;
`;

function toMessage(row: MessageRow): ArchivedMessage {
  return {
    chatJid: row.chat_jid,
    id: row.id,
    senderJid: row.sender_jid,
    senderName: row.sender_name,
    fromMe: row.from_me === 1,
    timestamp: row.timestamp,
    type: row.type,
    text: row.text,
    quotedId: row.quoted_id,
    media: row.media ? (JSON.parse(row.media) as MediaRef) : null,
    editedAt: row.edited_at ?? null,
    deletedAt: row.deleted_at ?? null,
  };
}

function toChat(row: ChatRow): Chat {
  return { jid: row.jid, name: row.name, isGroup: row.is_group === 1, lastMessageAt: row.last_message_at };
}

/** Turns free text into an FTS5 query that matches every word as a prefix, with no syntax to trip over. */
export function ftsQuery(text: string): string {
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map((w) => `"${w}"*`).join(' ');
}

/**
 * The local message archive: one WhatsApp account at a time.
 * Linking a different account, or unlinking, wipes it.
 */
export class Archive {
  readonly db: Database.Database;
  /** Called after every wipe: whatever lives next to the archive (media files) goes too. */
  private readonly wipeListeners: (() => void)[] = [];

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    // Archives made before edits and deletes were tracked gain the two columns in place.
    const columns = new Set((this.db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name));
    if (!columns.has('edited_at')) this.db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');
    if (!columns.has('deleted_at')) this.db.exec('ALTER TABLE messages ADD COLUMN deleted_at INTEGER');
    // Status updates were archived by the first builds; they are not conversations.
    this.db.exec(`DELETE FROM messages WHERE chat_jid = 'status@broadcast'; DELETE FROM chats WHERE jid = 'status@broadcast';`);
  }

  close(): void {
    this.db.close();
  }

  // --- account -------------------------------------------------------------

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  accountJid(): string | null {
    return this.getMeta('account_jid');
  }

  /**
   * Records which account the archive belongs to. A different account than the one on file
   * means a new link: everything from the old one is deleted first. Returns true when it wiped.
   */
  claimAccount(jid: string): boolean {
    const current = this.accountJid();
    if (current === jid) return false;
    const wiped = current !== null;
    if (wiped) this.wipe();
    this.setMeta('account_jid', jid);
    return wiped;
  }

  /** Deletes every message, chat, contact and setting. */
  wipe(): void {
    this.db.exec(`
      DELETE FROM messages;
      DELETE FROM chats;
      DELETE FROM contacts;
      DELETE FROM meta;
      DELETE FROM pn_lid;
      DELETE FROM polls;
      DELETE FROM poll_votes;
      DELETE FROM reactions;
      DELETE FROM media_files;
      INSERT INTO messages_fts (messages_fts) VALUES ('rebuild');
    `);
    this.db.exec('VACUUM');
    for (const listener of this.wipeListeners) listener();
  }

  onWipe(listener: () => void): void {
    this.wipeListeners.push(listener);
  }

  // --- privacy LIDs ----------------------------------------------------------
  //
  // WhatsApp increasingly names people by a privacy ID ("…@lid") instead of their number.
  // For people in your address book WuzAPI can tell which LID belongs to which number;
  // the archive files everything under the number, so one person is one chat.

  /** The phone-number JID behind a LID, when known; any other JID comes back unchanged. */
  resolveJid(jid: string): string {
    if (!jid.endsWith('@lid')) return jid;
    const row = this.db.prepare('SELECT pn FROM pn_lid WHERE lid = ?').get(jid) as { pn: string } | undefined;
    return row?.pn ?? jid;
  }

  /** Numbers whose LID was looked up after `since` (unix seconds): no need to ask again. */
  checkedPns(since: number): Set<string> {
    const rows = this.db.prepare('SELECT pn FROM pn_lid WHERE checked_at >= ?').all(since) as { pn: string }[];
    return new Set(rows.map((r) => r.pn));
  }

  /** Records a lookup and, when there is a LID, moves everything filed under it to the number. */
  recordLid(pn: string, lid: string | null, now = Math.floor(Date.now() / 1000)): void {
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO pn_lid (pn, lid, checked_at) VALUES (?, ?, ?) ON CONFLICT (pn) DO UPDATE SET lid = excluded.lid, checked_at = excluded.checked_at')
        .run(pn, lid, now);
      if (lid) this.mergeJid(lid, pn);
    })();
  }

  /** Moves messages, chat and contact from one JID to another, keeping one copy of each message. */
  mergeJid(from: string, to: string): void {
    const p = { from, to };
    this.db.prepare('UPDATE OR IGNORE messages SET chat_jid = @to WHERE chat_jid = @from').run(p);
    this.db.prepare('DELETE FROM messages WHERE chat_jid = @from').run(p);
    this.db.prepare('UPDATE messages SET sender_jid = @to WHERE sender_jid = @from').run(p);
    this.db
      .prepare(
        `INSERT INTO chats (jid, name, is_group, last_message_at)
         SELECT @to, name, is_group, last_message_at FROM chats WHERE jid = @from
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(chats.name, excluded.name),
           last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0))`,
      )
      .run(p);
    this.db.prepare('DELETE FROM chats WHERE jid = @from').run(p);
    this.db
      .prepare(
        `INSERT INTO contacts (jid, name, push_name)
         SELECT @to, name, push_name FROM contacts WHERE jid = @from
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(contacts.name, excluded.name),
           push_name = COALESCE(contacts.push_name, excluded.push_name)`,
      )
      .run(p);
    this.db.prepare('DELETE FROM contacts WHERE jid = @from').run(p);
    this.db.prepare('UPDATE OR IGNORE poll_votes SET voter_jid = @to WHERE voter_jid = @from').run(p);
    this.db.prepare('DELETE FROM poll_votes WHERE voter_jid = @from').run(p);
    this.db.prepare('UPDATE polls SET chat_jid = @to WHERE chat_jid = @from').run(p);
    this.db.prepare('UPDATE OR IGNORE reactions SET chat_jid = @to WHERE chat_jid = @from').run(p);
    this.db.prepare('DELETE FROM reactions WHERE chat_jid = @from').run(p);
    this.db.prepare('UPDATE OR IGNORE reactions SET reactor_jid = @to WHERE reactor_jid = @from').run(p);
    this.db.prepare('DELETE FROM reactions WHERE reactor_jid = @from').run(p);
    this.db.prepare('UPDATE OR IGNORE media_files SET chat_jid = @to WHERE chat_jid = @from').run(p);
    this.db.prepare('DELETE FROM media_files WHERE chat_jid = @from').run(p);
  }

  /** Files a message under phone numbers wherever the LID is known. */
  canonical(m: ArchivedMessage): ArchivedMessage {
    const chatJid = this.resolveJid(m.chatJid);
    const senderJid = this.resolveJid(m.senderJid);
    return chatJid === m.chatJid && senderJid === m.senderJid ? m : { ...m, chatJid, senderJid };
  }

  // --- writing -------------------------------------------------------------

  upsertChat(jid: string, fields: { name?: string | null; isGroup?: boolean; lastMessageAt?: number }): void {
    this.db
      .prepare(
        `INSERT INTO chats (jid, name, is_group, last_message_at) VALUES (@jid, @name, @isGroup, @lastMessageAt)
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(excluded.name, chats.name),
           is_group = MAX(chats.is_group, excluded.is_group),
           last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0))`,
      )
      .run({
        jid,
        name: fields.name ?? null,
        isGroup: fields.isGroup || jid.endsWith('@g.us') ? 1 : 0,
        lastMessageAt: fields.lastMessageAt ?? null,
      });
  }

  upsertContact(jid: string, fields: { name?: string | null; pushName?: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO contacts (jid, name, push_name) VALUES (@jid, @name, @pushName)
         ON CONFLICT (jid) DO UPDATE SET
           name = COALESCE(excluded.name, contacts.name),
           push_name = COALESCE(excluded.push_name, contacts.push_name)`,
      )
      .run({ jid, name: fields.name ?? null, pushName: fields.pushName ?? null });
  }

  /** Stores a message once; a second copy of the same id (live + history) changes nothing. */
  addMessage(m: ArchivedMessage): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO messages (chat_jid, id, sender_jid, sender_name, from_me, timestamp, type, text, quoted_id, media, edited_at, deleted_at)
         VALUES (@chatJid, @id, @senderJid, @senderName, @fromMe, @timestamp, @type, @text, @quotedId, @media, @editedAt, @deletedAt)
         ON CONFLICT (chat_jid, id) DO NOTHING`,
      )
      .run({
        ...m,
        fromMe: m.fromMe ? 1 : 0,
        media: m.media ? JSON.stringify(m.media) : null,
        editedAt: m.editedAt ?? null,
        deletedAt: m.deletedAt ?? null,
      });
    this.upsertChat(m.chatJid, { lastMessageAt: m.timestamp });
    if (!m.fromMe && m.senderName) this.upsertContact(m.senderJid, { pushName: m.senderName });
    return result.changes > 0;
  }

  addMessages(messages: ArchivedMessage[]): number {
    let added = 0;
    this.db.transaction(() => {
      for (const m of messages) if (this.addMessage(m)) added++;
    })();
    return added;
  }

  /**
   * The sender deleted a message for everyone: its text and media reference go, a mark stays.
   * Returns false when the message is not in the archive (or was already deleted).
   */
  markDeleted(chatJid: string, id: string, at = Math.floor(Date.now() / 1000)): boolean {
    const r = this.db
      .prepare('UPDATE messages SET text = NULL, media = NULL, deleted_at = ? WHERE chat_jid = ? AND id = ? AND deleted_at IS NULL')
      .run(at, chatJid, id);
    return r.changes > 0;
  }

  /** The sender edited a message: the new text replaces the old one. */
  markEdited(chatJid: string, id: string, text: string, at = Math.floor(Date.now() / 1000)): boolean {
    const r = this.db
      .prepare('UPDATE messages SET text = ?, edited_at = ? WHERE chat_jid = ? AND id = ? AND deleted_at IS NULL')
      .run(text, at, chatJid, id);
    return r.changes > 0;
  }

  // --- media files -------------------------------------------------------------

  getMediaFile(chatJid: string, id: string): MediaFile | null {
    const row = this.db.prepare('SELECT * FROM media_files WHERE chat_jid = ? AND id = ?').get(chatJid, id) as
      | { chat_jid: string; id: string; file: string; mimetype: string; size: number; saved_at: number }
      | undefined;
    return row ? { chatJid: row.chat_jid, id: row.id, file: row.file, mimetype: row.mimetype, size: row.size, savedAt: row.saved_at } : null;
  }

  putMediaFile(f: MediaFile): void {
    this.db
      .prepare(
        `INSERT INTO media_files (chat_jid, id, file, mimetype, size, saved_at) VALUES (@chatJid, @id, @file, @mimetype, @size, @savedAt)
         ON CONFLICT (chat_jid, id) DO UPDATE SET file = excluded.file, mimetype = excluded.mimetype, size = excluded.size, saved_at = excluded.saved_at`,
      )
      .run(f);
  }

  /** Forgets a media file and returns its name, so the caller can remove it from disk. */
  deleteMediaFile(chatJid: string, id: string): string | null {
    const f = this.getMediaFile(chatJid, id);
    if (f) this.db.prepare('DELETE FROM media_files WHERE chat_jid = ? AND id = ?').run(chatJid, id);
    return f?.file ?? null;
  }

  mediaStats(): { files: number; bytes: number } {
    const row = this.db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM media_files').get() as { files: number; bytes: number };
    return row;
  }

  // --- polls -----------------------------------------------------------------

  recordPoll(p: Poll): void {
    this.db
      .prepare('INSERT INTO polls (id, chat_jid, question, options) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING')
      .run(p.id, p.chatJid, p.question, JSON.stringify(p.options));
  }

  /** Keeps each person's latest vote; an older one arriving late (history after live) changes nothing. */
  recordVote(v: PollVote): boolean {
    const voter = this.resolveJid(v.voterJid === 'me' ? (this.accountJid() ?? 'me') : v.voterJid);
    const r = this.db
      .prepare(
        `INSERT INTO poll_votes (poll_id, voter_jid, hashes, ts) VALUES (?, ?, ?, ?)
         ON CONFLICT (poll_id, voter_jid) DO UPDATE SET hashes = excluded.hashes, ts = excluded.ts WHERE excluded.ts >= poll_votes.ts`,
      )
      .run(v.pollId, voter, JSON.stringify(v.hashes), v.timestamp);
    return r.changes > 0;
  }

  /** Keeps the latest reaction of a person on a message; an empty emoji removes it. Older events lose. */
  recordReaction(r: { chatJid: string; messageId: string; reactorJid: string; emoji: string; timestamp: number }): boolean {
    const current = this.db
      .prepare('SELECT ts FROM reactions WHERE chat_jid = ? AND message_id = ? AND reactor_jid = ?')
      .get(r.chatJid, r.messageId, r.reactorJid) as { ts: number } | undefined;
    if (current && current.ts > r.timestamp) return false;
    if (!r.emoji) {
      this.db.prepare('DELETE FROM reactions WHERE chat_jid = ? AND message_id = ? AND reactor_jid = ?').run(r.chatJid, r.messageId, r.reactorJid);
      return true;
    }
    this.db
      .prepare(
        `INSERT INTO reactions (chat_jid, message_id, reactor_jid, emoji, ts) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (chat_jid, message_id, reactor_jid) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts`,
      )
      .run(r.chatJid, r.messageId, r.reactorJid, r.emoji, r.timestamp);
    return true;
  }

  /** The reactions on one message, oldest first. Without a chat, the message id alone is used. */
  reactionsFor(messageId: string, chatJid?: string): Reaction[] {
    const rows = (
      chatJid
        ? this.db.prepare('SELECT * FROM reactions WHERE message_id = ? AND chat_jid = ? ORDER BY ts').all(messageId, chatJid)
        : this.db.prepare('SELECT * FROM reactions WHERE message_id = ? ORDER BY ts').all(messageId)
    ) as { chat_jid: string; message_id: string; reactor_jid: string; emoji: string; ts: number }[];
    return rows.map((r) => ({ chatJid: r.chat_jid, messageId: r.message_id, reactorJid: r.reactor_jid, emoji: r.emoji, timestamp: r.ts }));
  }

  getPoll(id: string): Poll | null {
    const row = this.db.prepare('SELECT * FROM polls WHERE id = ?').get(id) as
      | { id: string; chat_jid: string; question: string; options: string }
      | undefined;
    if (row) return { id: row.id, chatJid: row.chat_jid, question: row.question, options: JSON.parse(row.options) as string[] };
    // Polls archived before polls had their own table: the text reads "question — A / B".
    const m = this.getMessage(id);
    if (!m || m.type !== 'poll' || !m.text) return null;
    const [question, options = ''] = m.text.split(' — ');
    return { id, chatJid: m.chatJid, question: question!, options: options ? options.split(' / ') : [] };
  }

  /** The most recent poll in a chat. */
  latestPoll(chatJid: string): Poll | null {
    const row = this.db
      .prepare(`SELECT id FROM messages WHERE chat_jid = ? AND type = 'poll' ORDER BY timestamp DESC LIMIT 1`)
      .get(chatJid) as { id: string } | undefined;
    return row ? this.getPoll(row.id) : null;
  }

  voteCount(pollId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM poll_votes WHERE poll_id = ?').get(pollId) as { n: number }).n;
  }

  pollResults(pollId: string): PollResults | null {
    const poll = this.getPoll(pollId);
    if (!poll) return null;
    const byHash = new Map(poll.options.map((o) => [createHash('sha256').update(o).digest('base64'), o]));
    const options = poll.options.map((option) => ({ option, voters: [] as string[] }));
    const unmatched: string[] = [];
    const rows = this.db.prepare('SELECT voter_jid, hashes, ts FROM poll_votes WHERE poll_id = ? ORDER BY ts').all(pollId) as {
      voter_jid: string;
      hashes: string;
      ts: number;
    }[];
    for (const r of rows) {
      const hashes = JSON.parse(r.hashes) as string[];
      if (!hashes.length) continue;
      let matched = false;
      for (const h of hashes) {
        const option = byHash.get(h);
        if (option === undefined) continue;
        options.find((o) => o.option === option)!.voters.push(r.voter_jid);
        matched = true;
      }
      if (!matched) unmatched.push(r.voter_jid);
    }
    return { poll, options, unmatched, since: rows.length ? rows[0]!.ts : null };
  }

  // --- reading -------------------------------------------------------------

  stats(): { chats: number; messages: number; contacts: number; oldest: number | null; newest: number | null; unresolved: number } {
    const one = (sql: string) => (this.db.prepare(sql).get() as { n: number | null }).n;
    return {
      unresolved: one(`SELECT COUNT(*) AS n FROM chats WHERE jid LIKE '%@lid'`) ?? 0,
      chats: one('SELECT COUNT(*) AS n FROM chats') ?? 0,
      messages: one('SELECT COUNT(*) AS n FROM messages') ?? 0,
      contacts: one('SELECT COUNT(*) AS n FROM contacts') ?? 0,
      oldest: one('SELECT MIN(timestamp) AS n FROM messages'),
      newest: one('SELECT MAX(timestamp) AS n FROM messages'),
    };
  }

  /** Best display name for a JID: saved contact name, then chat name, then the name they set themselves. */
  displayName(jid: string): string | null {
    const row = this.db
      .prepare(
        `SELECT COALESCE(c.name, ch.name, c.push_name) AS name
         FROM (SELECT ? AS jid) j
         LEFT JOIN contacts c ON c.jid = j.jid
         LEFT JOIN chats ch ON ch.jid = j.jid`,
      )
      .get(jid) as { name: string | null };
    return row.name;
  }

  getChat(jid: string): Chat | null {
    const row = this.db.prepare('SELECT * FROM chats WHERE jid = ?').get(jid) as ChatRow | undefined;
    return row ? toChat(row) : null;
  }

  listChats(opts: { query?: string; limit: number; offset: number; groupsOnly?: boolean }): Chat[] {
    const where: string[] = [];
    const params: Record<string, unknown> = { limit: opts.limit, offset: opts.offset };
    if (opts.query) {
      where.push(`(ch.name LIKE @q OR ch.jid LIKE @q OR c.name LIKE @q OR c.push_name LIKE @q)`);
      params.q = `%${opts.query}%`;
    }
    if (opts.groupsOnly) where.push('ch.is_group = 1');
    const rows = this.db
      .prepare(
        `SELECT ch.jid, COALESCE(ch.name, c.name, c.push_name) AS name, ch.is_group, ch.last_message_at
         FROM chats ch LEFT JOIN contacts c ON c.jid = ch.jid
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY ch.last_message_at DESC NULLS LAST
         LIMIT @limit OFFSET @offset`,
      )
      .all(params) as ChatRow[];
    return rows.map(toChat);
  }

  searchContacts(query: string, limit: number): Contact[] {
    const q = `%${query}%`;
    const rows = this.db
      .prepare(
        `SELECT jid, name, push_name FROM contacts
         WHERE jid NOT LIKE '%@g.us' AND (name LIKE ? OR push_name LIKE ? OR jid LIKE ?)
         ORDER BY name IS NULL, name, push_name
         LIMIT ?`,
      )
      .all(q, q, q, limit) as { jid: string; name: string | null; push_name: string | null }[];
    return rows.map((r) => ({ jid: r.jid, name: r.name, pushName: r.push_name }));
  }

  listMessages(opts: {
    chatJid?: string;
    senderJid?: string;
    after?: number;
    before?: number;
    query?: string;
    limit: number;
    offset: number;
  }): ArchivedMessage[] {
    const where: string[] = [];
    const params: Record<string, unknown> = { limit: opts.limit, offset: opts.offset };
    let from = 'messages m';
    if (opts.query) {
      const match = ftsQuery(opts.query);
      if (!match) return [];
      from = 'messages_fts f JOIN messages m ON m.rowid = f.rowid';
      where.push('messages_fts MATCH @match');
      params.match = match;
    }
    if (opts.chatJid) (where.push('m.chat_jid = @chatJid'), (params.chatJid = opts.chatJid));
    if (opts.senderJid) (where.push('m.sender_jid = @senderJid'), (params.senderJid = opts.senderJid));
    if (opts.after !== undefined) (where.push('m.timestamp >= @after'), (params.after = opts.after));
    if (opts.before !== undefined) (where.push('m.timestamp <= @before'), (params.before = opts.before));
    const rows = this.db
      .prepare(
        `SELECT m.* FROM ${from}
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY m.timestamp DESC
         LIMIT @limit OFFSET @offset`,
      )
      .all(params) as MessageRow[];
    return rows.map(toMessage);
  }

  getMessage(id: string, chatJid?: string): ArchivedMessage | null {
    const row = (
      chatJid
        ? this.db.prepare('SELECT * FROM messages WHERE id = ? AND chat_jid = ?').get(id, chatJid)
        : this.db.prepare('SELECT * FROM messages WHERE id = ? ORDER BY timestamp DESC LIMIT 1').get(id)
    ) as MessageRow | undefined;
    return row ? toMessage(row) : null;
  }

  /** The messages just before and just after one message, in time order. */
  messageContext(id: string, chatJid: string | undefined, before: number, after: number): ArchivedMessage[] | null {
    const target = this.getMessage(id, chatJid);
    if (!target) return null;
    const older = this.db
      .prepare(
        `SELECT * FROM messages WHERE chat_jid = ? AND (timestamp < ? OR (timestamp = ? AND rowid < (SELECT rowid FROM messages WHERE chat_jid = ? AND id = ?)))
         ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
      )
      .all(target.chatJid, target.timestamp, target.timestamp, target.chatJid, target.id, before) as MessageRow[];
    const newer = this.db
      .prepare(
        `SELECT * FROM messages WHERE chat_jid = ? AND (timestamp > ? OR (timestamp = ? AND rowid > (SELECT rowid FROM messages WHERE chat_jid = ? AND id = ?)))
         ORDER BY timestamp ASC, rowid ASC LIMIT ?`,
      )
      .all(target.chatJid, target.timestamp, target.timestamp, target.chatJid, target.id, after) as MessageRow[];
    return [...older.reverse().map(toMessage), target, ...newer.map(toMessage)];
  }
}
