# Architecture

## Two services

```
                        your computer
┌──────────────────────────────────────────────────────────────┐
│  wuzapi (WuzAPI 1.1.0)               wuzapi-mcp (this repo)  │
│  ─ WhatsApp session                  ─ archive.db (SQLite)   │
│  ─ REST API  :8080  ◀──── REST ────  ─ page        /         │
│  ─ events  ──── signed webhook ───▶  ─ MCP         /mcp      │
│                                      ─ webhook     /webhook  │
│  127.0.0.1:8090                      127.0.0.1:8091          │
└──────────────────────────────────────────────────────────────┘
        ▲                                     ▲
   WhatsApp servers                      Claude Code
```

- **WuzAPI** joins your account as a linked device and turns WhatsApp into a REST API. It runs
  unmodified, from its official image, with `-skipmedia` (events carry references to media, not the
  files).
- **wuzapi-mcp** is one Node process: it receives events, writes the archive, serves the page, and
  answers MCP requests. Source in `src/`.

Both ports are published on `127.0.0.1` only. Inside Docker the two services talk over their own
network. In [hosted mode](hosted.md) neither port is published: a Caddy container terminates HTTPS
and forwards to `wuzapi-mcp:3000`, and the server asks for a login (below).

## How a message travels

1. Someone writes to you. WhatsApp delivers it to your phone and to every linked device, WuzAPI
   included.
2. WuzAPI posts a `Message` event to `http://wuzapi-mcp:3000/webhook/wuzapi`, signed with
   HMAC-SHA256 over the exact body (`x-hmac-signature`). wuzapi-mcp checks the signature against
   `WUZAPI_GLOBAL_HMAC_KEY` and refuses anything that does not match.
3. The message is normalised (`src/ingest/normalize.ts`): text, caption, reply target, media
   reference, type. Protocol traffic (key exchange, receipts) and status updates are dropped —
   except edits and deletes, below, and reactions, kept in their own table (`reactions`: the latest
   emoji of each person on each message; an empty emoji removes it).
4. It is stored once, keyed by chat and message id (`src/archive/archive.ts`), and indexed for
   full-text search (SQLite FTS5, accents ignored).
5. If it carries media of a kind in `MEDIA_PREFETCH`, the file is queued for a copy
   (`src/media/store.ts`): one download at a time, in the background, three attempts.
6. When Claude calls a read tool, the answer comes from the archive. When it sends, reacts or
   downloads, wuzapi-mcp calls WuzAPI's REST API.

Messages you send from your phone arrive the same way. The ones Claude sends do not: WhatsApp sends
no event back to the device that sent a message, so each send tool files the message in the archive
itself as soon as WuzAPI confirms it (`src/tools/write.ts`), and a poll's question and options with
it. That is what lets Claude later edit, delete, pin, react to or quote its own messages.

## Edits and deletes

An edit arrives as a protocol message pointing at the original: the archive replaces the text and
marks it edited. A delete for everyone arrives the same way: the archive clears the text, the media
reference and the kept file, and leaves a mark, so the conversation still shows that something was
deleted. History from the phone holds deleted messages as empty stubs, which become the same mark.
When Claude edits or deletes, WuzAPI does not publish an event, so the tool updates the archive
itself.

## Media

Media files are kept in the `mcp-data` volume (`media/`), named by a hash of chat and message id,
and listed in `media_files`. `download_media` reads the kept copy, or downloads the file through
WuzAPI and keeps it. It returns three things:

- the file inside the answer, for photos (and short text files), so the assistant sees it;
- a link, `PUBLIC_URL/media/<token>`: chat, message id and expiry signed with HMAC-SHA256 under a
  random key kept in the archive, valid `MEDIA_LINK_HOURS`. It needs no login, so it works from a
  phone's browser in hosted mode; the key changes when the archive is wiped, which voids every link;
- a copy in `DOWNLOADS_DIR`, for programs on the same machine.

The image starts as root only to fix ownership: `docker-entrypoint.sh` runs the server as the owner
of the downloads folder (or hands a folder Docker created to the image's own user), makes the data
volume theirs, and drops privileges with `setpriv`.

## History

When a phone links, it sends its history in batches (`HistorySync` events): up to
`WUZAPI_SYNC_DAYS` days, as much as the phone chooses. The page shows the batches arriving and,
two minutes after the last one, the total.

History sent before wuzapi-mcp was listening is not lost only if WuzAPI kept a copy. wuzapi-mcp
imports WuzAPI's stored history at start, but WuzAPI 1.1.0 cannot store it on SQLite, so in
practice the history comes from linking.

## One account, and when the archive is wiped

The archive belongs to one WhatsApp account at a time.

| Event | What happens |
|---|---|
| A phone links through the QR (`PairSuccess`) | The archive is emptied, then filled by the phone's history. |
| Unlink button on the page | Logout from WhatsApp, archive emptied, WuzAPI user deleted with everything it stored, a fresh user created. |
| Device removed on the phone (`LoggedOut`) | Same as the button, without the logout. |
| A different account found linked at start | The archive is emptied. |
| Restart of the computer or the containers | Nothing is lost. |

## Phone numbers and privacy IDs

WhatsApp increasingly identifies people by a privacy ID (`…@lid`) instead of their number, so one
person can appear under two identities. wuzapi-mcp files everything under the phone number
whenever it can:

- events that carry both identities use the number;
- for everyone in your address book, wuzapi-mcp asks WuzAPI which privacy ID belongs to the
  number (`GET /user/lid/{jid}`), keeps the pair, and merges any chat or sender filed under the
  privacy ID into the number. Numbers are re-checked weekly;
- new messages from a known privacy ID are filed under the number as they arrive.

People outside your address book stay under their privacy ID, with the name they chose.

## Command line

`src/cli.ts` gives scripts on the same machine `send`, `reactions` and `messages`, run inside the
container with `docker compose exec wuzapi-mcp node src/cli.ts …`. It loads the same
configuration and opens the same archive (SQLite in WAL mode, so it runs next to the server), files
what it sends as `send_message` does, and prints JSON. Started as root (the default for `docker
exec`), it first switches to the owner of `DATA_DIR`, the user the server runs as. In hosted mode
`key-add`, `key-list` and `key-revoke` manage the agent keys in `auth.db`. It has no login of its own: running
`docker exec` already means owning the machine.

## Poll votes

WhatsApp encrypts votes. WuzAPI decrypts each one and adds it to the `Message` webhook as
`pollVote`, with the chosen options as SHA-256 hashes of their text. wuzapi-mcp keeps every poll's
options and each person's latest vote, and matches the hashes back to the options when asked. The
phone also attaches the votes to a poll when it sends history, so `get_poll_results` can ask for
the chat's recent history to fill in votes cast before they were kept. That is up to the phone,
and it may send nothing.

## What is stored where

| Where | What |
|---|---|
| volume `mcp-data` → `archive.db` | messages (text, captions, media references), chats, contacts' names, privacy-ID pairs |
| volume `mcp-data` → `auth.db` (hosted mode) | OAuth clients, hashed codes, tokens, browser sessions and agent keys |
| volumes `caddy-data`, `caddy-config` (hosted mode) | the HTTPS certificate and Caddy's state |
| volume `wuzapi-data` | the WhatsApp session keys and WuzAPI's own database |
| volume `wuzapi-files` | files WuzAPI handles while sending |
| volume `mcp-data` → `media/` | media copied on arrival or on request (see Media above) |
| `DOWNLOADS_DIR` (`Downloads/wuzapi-mcp` in your home folder) | copies of media Claude downloaded; mounted at `/downloads` inside the container |
| `FILES_ROOT` (your home folder), read-only | what `send_file` and `send_voice` may read; mounted at `/files`. Claude gives paths of your computer and `src/paths.ts` maps them to the mount, Windows paths included |
| `.env` | secrets and settings |

`docker compose down -v` deletes all three volumes.

## The MCP endpoint

`POST /mcp` speaks MCP's Streamable HTTP transport, stateless: each request gets a fresh server
over the same archive. Tool definitions are in `src/tools/`; every description that returns message
text says that the text is untrusted. The server's instructions tell the client to confirm before
sending anything the user did not ask for.

Every tool that fails writes one line to the log — `tool <name> failed: <error>` — with the tool's
name and the error only, never its arguments or any message text.

Locally there is no authentication: the endpoint is reachable from your computer only, and every
request's `Host` header must be `127.0.0.1`, `localhost`, `wuzapi-mcp` or the host of `PUBLIC_URL`,
which stops web pages in your browser from reaching it through DNS rebinding.

## Hosted mode: the login

With `OWNER_PASSPHRASE` set (`src/config.ts` → `config.hosted`), `src/http/server.ts` mounts the
owner login and an OAuth 2.1 authorization server, both in `src/http/auth/`:

- `store.ts` — `auth.db`, a second SQLite file in the data volume: registered clients, authorization
  codes, access and refresh tokens, browser sessions, agent keys. Codes, tokens, session ids and
  keys are random 32-byte values stored as SHA-256 hashes; expired rows are pruned hourly. Unlinking WhatsApp wipes
  `archive.db`, never `auth.db`.
- `owner.ts` — the passphrase check (constant time, five failures per address then 15 minutes of
  429), the `wuzapi_owner` cookie (HttpOnly, Secure on https, SameSite=Lax, 30 days) and the
  same-origin check on every form post.
- `provider.ts` — the SDK's `OAuthServerProvider`: dynamic client registration (https redirects, or
  http on localhost for native clients), the consent page, single-use codes (10 minutes), access
  tokens (1 hour) paired with refresh tokens (90 days) that rotate on every refresh, revocation. `verifyAccessToken` also accepts an agent key: `wmk_…`, one
  per agent, no expiry, same tools as a token, gone at the next request once revoked. The page
  manages keys through `/api/keys` (owner cookie, same origin, JSON).
- The SDK's `mcpAuthRouter` serves `/.well-known/oauth-protected-resource/mcp`,
  `/.well-known/oauth-authorization-server`, `/authorize`, `/token`, `/register` and `/revoke`, and
  `requireBearerAuth` guards `/mcp`: no token means `401` with the `resource_metadata` pointer the
  clients discover the login from. PKCE (S256) is verified by the SDK.

The flow an assistant goes through: `401` on `/mcp` → reads the two metadata documents → registers
itself → sends the owner to `/authorize` → the owner types the passphrase on the consent page (or
just clicks *Allow* with a live cookie) → `/oauth/approve` issues a code and redirects back → the
assistant swaps the code for tokens at `/token` → calls `/mcp` with the bearer token, refreshing
before it expires.
