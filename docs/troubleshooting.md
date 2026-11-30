# Troubleshooting

Start with the page, **http://127.0.0.1:8091**, and the logs:

```bash
docker compose ps                       # are both services up?
docker compose logs -f wuzapi-mcp       # archive, webhooks, privacy-ID matching
docker compose logs -f wuzapi           # the WhatsApp side
```

## The page does not open

- `docker compose ps` should list `wuzapi` and `wuzapi-mcp` as *Up*. If not:
  `docker compose up -d`, then look at `docker compose logs wuzapi-mcp`.
- `Invalid configuration` in the logs: a setting in `.env` is missing or wrong; the message names
  it. A fresh `.env` comes from `scripts/init-env.sh` or `scripts\init-env.ps1` (they will not
  overwrite an existing one).
- A different port in `.env` (`MCP_HOST_PORT`) means a different address.

## "WuzAPI is not answering"

WuzAPI is still starting, or stopped. Wait a few seconds; if it stays, check
`docker compose logs wuzapi`.

## The QR does not appear, or keeps changing

The QR only exists while the page is open and nothing is linked. WhatsApp issues a new code every
20 seconds or so and the page follows it; after a minute or two WhatsApp stops issuing codes and
wuzapi-mcp starts a new round. If nothing appears for long, reload the page.

Do not use WuzAPI's own page at `127.0.0.1:8090/login`: in 1.1.0 it says "Connected!" without
showing a QR (see below).

## Linked, but the archive stays empty

- New messages arrive within seconds. If none do, look for `webhook rejected: bad signature` in
  `docker compose logs wuzapi-mcp`: the HMAC key differs between the two services, which only
  happens if `.env` was edited by hand. Restore it and `docker compose up -d`.
- History only comes with a link. If the phone was linked before wuzapi-mcp was running, its history
  went nowhere: unlink from the page and scan the QR again.

## The history is partial

The phone decides how much history to send, whatever `WUZAPI_SYNC_DAYS` asks for. Older chats and
long ones are often cut. Linking again does not usually bring more.

## A chat shows a privacy ID (…@lid) instead of a number

That person is not in your address book, so WhatsApp gives no number for them. If they are in your
address book, matching runs at start and every 30 minutes; the page shows how many chats are still
known only by a privacy ID.

## A tool failed, and you want to know which and why

Each failed tool call leaves one line in the log, with the tool's name and the error (never the
arguments or any message text):

```bash
docker compose logs wuzapi-mcp | grep " tool "
```

`No message … in the archive` means the message is not on file. Up to 0.5.0, messages sent by
Claude were not archived, so editing or deleting them failed this way.

## Claude Code does not see the tools

- `claude mcp list` should show `whatsapp` as connected. If it is missing, run the line on the
  page; if it is failing, check that the page opens.
- Tools are loaded when a session starts: open a new one after adding the server.

## Sending a file fails with "outside … the folder files can be sent from"

Only files under `FILES_ROOT` — your home folder by default — can be sent. Move the file there, or
see [configuration](configuration.md#files). Give the path as it is on your computer; on Windows
`C:\Users\me\…` and `C:/Users/me/…` both work.

## "WhatsApp no longer keeps this file"

WhatsApp keeps media on its servers for a few weeks. A file that arrived before wuzapi-mcp copied
media on arrival (version 0.5.0), or before it was running, cannot be downloaded any more: open it
on the phone. Files arriving from now on are copied as they come — see
[configuration](configuration.md#media) for which kinds.

## A download is not saved to the downloads folder

`download_media` still answers with the file and a link, and says why the copy failed. Usually the
folder belongs to another user: recreate the container with the current image
(`docker compose pull && docker compose up -d`), which runs the server as the folder's owner, or
on Linux give the folder to the image's user with `sudo chown -R 1000:1000 ~/Downloads/wuzapi-mcp`.
The page shows the problem under *Archive* while it lasts.

## Windows

- **Docker Desktop does not start, or says it needs WSL 2.** Docker Desktop runs Linux containers
  through WSL 2. Its installer turns WSL 2 on, but it may need a reboot, and on some PCs
  virtualisation has to be enabled in the BIOS/UEFI first. Docker's
  [Windows install page](https://docs.docker.com/desktop/setup/install/windows-install/) has the
  steps. `docker compose` only works once Docker Desktop shows *Engine running*.
- **PowerShell refuses to run `init-env.ps1`** ("running scripts is disabled on this system"). That
  is the execution policy. Run it as the README shows, with
  `powershell -ExecutionPolicy Bypass -File scripts\init-env.ps1`, which applies to that one run
  only.
- **Nothing is running after a reboot.** The containers restart on their own, but only once Docker
  Desktop is up. In Docker Desktop → Settings → General, turn on *Start Docker Desktop when you
  sign in*.
- **Times are in UTC.** Windows PowerShell 5.1 cannot translate the Windows time zone to the name
  Docker needs. Set `TZ=Europe/Rome` (or yours) in `.env`, then `docker compose up -d`.
- **`git clone` worked but `scripts/init-env.sh` fails in WSL with `\r` errors.** The repository
  ships a `.gitattributes` that keeps the script's line endings; if your Git converted them anyway,
  use `init-env.ps1` from PowerShell, or `git config core.autocrlf false` and clone again.

## Hosted mode

- **claude.ai says "Couldn't reach the MCP server".** From any computer, `curl -si -X POST https://your.host/mcp`
  must answer `401` with a `WWW-Authenticate` header, and
  `curl -s https://your.host/.well-known/oauth-protected-resource/mcp` must return JSON. If the
  name does not resolve, fix the DNS record; if the connection fails, ports 80 and 443 are not open
  or Caddy is not up (`docker compose logs caddy`); a certificate error means Caddy could not reach
  Let's Encrypt yet — wait a minute and look at the same logs.
- **"Authorization with the MCP server failed".** The passphrase page did not complete: a wrong
  passphrase, or the address is blocked after five wrong ones (wait fifteen minutes). Check the
  clock on the server too: `date` must be right, or tokens expire at once.
- **The page keeps asking to sign in.** The cookie lasts 30 days and is only sent over https: open
  the `https://` address, not `http://`. Clearing `auth.db` or changing the volume signs you out.
- **`docker compose up` complains about `PUBLIC_HOST`.** `COMPOSE_FILE` includes the hosted file,
  which needs `PUBLIC_HOST` in `.env`; set it to the host name in `PUBLIC_URL`.
- **`Invalid configuration` mentions `OWNER_PASSPHRASE` or `https`.** A `PUBLIC_URL` that is not
  this computer needs both: that is on purpose.

## Known WuzAPI issues

wuzapi-mcp works around these in WuzAPI 1.1.0; they are reported upstream.

- **History is not stored on SQLite.** With `history` > 0, every save fails with
  `no such table: whatsmeow_message_secrets`, so WuzAPI keeps no copy to import later. wuzapi-mcp
  sets `history` to 0 and relies on the phone's history at link time.
  ([asternic/wuzapi#393](https://github.com/asternic/wuzapi/issues/393))
- **The `/login` page never shows the QR.** It reads `LoggedIn`/`Connected` from the status, which
  WuzAPI returns as `loggedIn`/`connected`, and says "Connected!" while nothing is linked.
  wuzapi-mcp's own page shows the QR.
  ([asternic/wuzapi#394](https://github.com/asternic/wuzapi/issues/394))

Three more limit what can be offered:

- **No media retry.** whatsmeow can ask the phone to upload an expired file again, but WuzAPI has
  no endpoint for it, so expired media cannot be recovered; wuzapi-mcp copies media on arrival
  instead.
- **Archive, pin and mute made on the phone are not forwarded.** wuzapi-mcp can archive, pin and
  mute chats, but cannot tell which chats you archived elsewhere.
- **Setting your "about" text fails.** `/status/set/text` gets `graphql error: 400 Bad Request` from
  WhatsApp, so wuzapi-mcp offers no tool for it.

## Starting over

```bash
docker compose down -v      # deletes the session, the archive and WuzAPI's data
docker compose up -d
```

Then remove the old device on your phone and scan the new QR.
