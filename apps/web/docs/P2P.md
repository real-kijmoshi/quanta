# Quanta peer to peer (1.0.0 beta)

Quanta 1.0.0 beta runs in your browser, from the website. There is nothing to
install and no account. Your boards are saved on your own device. To work
together, you send a link, and the browsers connect to each other.

For local testing, run `npm run p2p` and open the printed address. For a static
host, run `npm run build:site` and serve `dist/site/` over HTTPS. Open `app/`
and set the WebSocket relay in Share. The default is `/signal` on the same host.
A static host needs a separate relay unless a proxy handles that path.

This is a beta. Export the boards you care about.

## Start a board

Open the app and draw. The board is saved in this browser (IndexedDB). It is not
uploaded anywhere.

Each browser keeps its own boards. Your laptop does not see the boards on your
tablet. A different browser, or a different address for the site, does not see
them either.

## Invite people

1. Open the board.
2. Press **Share** and copy the invite link.
3. Send the link to the people you want.
4. Keep the board open until they have it.

A newcomer receives the board from someone who has it open. If nobody does, they
wait. The relay has no copy to give them.

After that, everyone keeps a full copy. Each person can carry on when the others
are gone. Reopen your saved copy to rejoin. Opening an invitation again creates a separate copy. For each
card or stroke, the newest change wins.

An invite link is the key to the board. Anyone who has it can join, read, edit
and keep a copy, and can pass the link on. You cannot withdraw a link or remove
a copy that someone already has. Names are chosen by each person and are not
verified.

## Keep your boards safe

A browser can remove a site's data. This can happen when the disk is nearly full,
when you clear browsing data, or when a private window closes. Safari can also
remove data for sites you have not visited in a while. There is no copy on a
server to restore from.

- **Full backup.** Use “Back up all local boards” in the command palette. To restore a backup, choose “Import a local board backup”.
- **Export.** Use **Export board as JSON** in the board menu, or **Export JSON**
  in a board's actions menu. You get a `.quanta.json` file. Export one for each
  board you want to keep, and repeat after important work.
- **Import.** Use **Import a board file…** in the board menu, or drop the file on
  a board. It is added as a new board.
- **Move to another device.** Export on one and import on the other.
- **Ask the browser to keep the data.** If it lets you install the site as an
  app, or asks to allow persistent storage, accepting lowers the risk. It does
  not replace exports. On iPhone and iPad, an app added to the Home Screen has
  its own storage: export first, then import inside the app.

## Limits of the beta

- **16 people** at most in a room.
- **Some networks block direct connections.** Strict NAT, company or school
  networks may need a TURN server. This beta does not provide one.
- **Code cards.** Python is disabled in this beta. JavaScript runs in an isolated sandbox and shared cards ask for approval each time.
- **No AI assistant and no MCP server.**
- **No folders and no accounts.**
- **No handwriting recognition, OCR or audio transcription.** The static site
  does not include the models.
- **Sharing limits.** A board can contain up to 2,000 cards and 30 MiB of
  encoded content. Text on one card is limited to 64 KiB. Large attachments
  and external image links may not transfer. Export before splitting a board.
- **Concurrent edits.** A card or stroke is saved as a whole. If two people
  edit the same card offline, the winning version replaces the other one.
  Keep a backup before reconciling important offline edits.
- **Upgrades.** Close old tabs and export before upgrading. An older build
  cannot read the upgraded IndexedDB library. Old snapshots missing from
  the previous board list may reappear in the library after migration.
- **Boards from a self-hosted server** can lose their images, PDF pages and
  recordings. The exported file points to those files on the server instead of
  containing them.

If you need files on disk, host Python, AI, MCP, folders or accounts, use the
[self-hosted edition](../../../README.md). It still exists and is not
replaced by this beta. See also [Quanta on your own server](../../../docs/SELF_HOSTING.md).

## How it works

- The website is static files.
- Boards are stored in the browser.
- People connect with WebRTC data channels. Each browser connects to each of the
  others.
- A small **signaling relay** introduces the browsers to each other. Board edits
  do not go through it.

The exact rules are in the [protocol](P2P_PROTOCOL.md).

## Privacy

### The invite link

The link looks like `https://<site>/app/#p2p=<secret>&board=<boardId>`. The part
after `#` is not sent to any web server. The secret is 128 random bits.

### What the relay sees

- A **room hash**: SHA-256 of the secret with a fixed prefix. The relay never
  gets the secret.
- **Encrypted handshakes.** Connection setup messages are encrypted with AES-GCM,
  using a key derived from the secret. The relay cannot read or alter them.
- A peer id for each connection.
- What any server sees: your IP address, when you connect, how many are in the
  room, and the size of messages.

The relay never receives your boards. The relay in this repository writes nothing
to disk and never logs message contents. A relay run by someone else is bound by
their choices, but it still has no key.

### What the other people see

Everyone in the room gets the board, your edits, the name and colour you chose,
and your cursor and selection. Because the connection is direct, they can also
learn your IP address. WebRTC encrypts the data between browsers.

### Other services

- **STUN servers**, by default from Cloudflare and Google, help browsers find a
  route to each other. They see your IP address.
- **A TURN server**, if one is used, passes encrypted traffic along. It sees IP
  addresses and how much data moves, not the board.
- **The website host** sees ordinary web requests. It serves the app's code, so
  you are trusting it to serve that code unchanged.
- **Google Fonts** serves fonts and sees your IP address.

### Code cards

JavaScript runs inside a sandboxed frame on an opaque origin. Shared cards
require approval each time. Read the source before approving it. The resulting
output becomes part of the shared board. Python is disabled in this edition.

## Run your own relay

The relay is a small Node 22 program in this repository, `signal/server.mjs`. It
keeps no data on disk. Setup and settings are in
[signal/README.md](../../relay/README.md).

A relay only introduces people. It is not a TURN server and does not help with
networks that block direct connections.

## FAQ

**Do I need to install anything?**
No. Open the website.

**Do I need an account?**
No.

**Where are my boards?**
In the browser on your device. Nowhere else, until someone joins with your link.

**Someone opened my link and sees nothing. Why?**
Perhaps nobody has the board open. Open it and keep the tab open. If it was
already open, their network or yours may be blocking the direct connection. Try
another network.

**The room is full.**
It already has 16 connections. Someone has to leave.

**Can I work alone without sharing?**
Yes. Sharing is optional.

**The relay is down. Have I lost my boards?**
No. They are on your device. New connections wait until the relay is back.

**I cleared my browser data. Can you restore my boards?**
No. There is no server copy. Import an export, or ask someone who joined the
board to export it for you.

**Is it the same as the self-hosted Quanta?**
The canvas is the same app. The self-hosted edition adds a Node server with
files on disk, Python, AI, MCP, folders and accounts.
