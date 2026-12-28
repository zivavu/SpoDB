# SpoDB

A key-value store that lives in a Spotify playlist. Each row is a made-up "local file" whose title, artist and album hold the data. A toy: do not keep your only copy of anything in it.

## Run

Needs Windows, Node 22, the Spotify desktop app, and a Spotify app Client ID ([how to get one](experiment/README.md#3-check-spotifys-servers)).

```powershell
$env:SPOTIFY_CLIENT_ID = "your-client-id"
```

```powershell
node src/shell.mjs "https://open.spotify.com/playlist/..."
```

```
spodb> put user:1 {"name": "Ala"}
spodb> get user:1
spodb> scan user:
spodb> del user:1
spodb> compact
```

**Reads** use the Web API. **Writes** cannot, so SpoDB opens the playlist in the desktop app, brings it to the front and presses Ctrl+V, then checks through the API that the rows arrived. If that fails, it asks you to paste. Add `--manual` to always paste yourself. Writing replaces your clipboard, so leave the keyboard and mouse alone for the few seconds it takes.

## Host a website from it

The files in `site/` can live in the playlist too. Try them locally first, without Spotify:

```powershell
node src/site.mjs preview
```

Store them in the playlist. This pastes into Spotify, like any write, and only sends files that changed:

```powershell
node src/site.mjs publish "https://open.spotify.com/playlist/..."
```

Then serve them from the playlist at <http://127.0.0.1:3000>:

```powershell
node src/site.mjs serve "https://open.spotify.com/playlist/..."
```

The server only needs read access. It keeps no copy of the site: every request reads the whole playlist from Spotify, so a published change shows on the next reload. It also means each visit costs at least one API request per file, plus one more for every further 100 playlist rows. When Spotify limits the rate or fails, visitors get a 503 page until it answers again. Set `PORT` and `HOST` to listen elsewhere. A page can fetch `/_spodb.json?path=/index.html` to list the rows it is stored in.

Files are compressed first and can take up to about 145 KB each after that. Deleting a file from the folder removes it from the site on the next publish.

A `.txt` file that fits in one row is stored as it is, so its track title stays readable. A page can load all the text files of a folder without another request by including `<script type="application/json" data-spodb="/song/"></script>`; the server fills it in. It also adds the link to the playlist and the number of songs in it.

### OpenMosh Lite

`openmosh-lite/site/` is a small version of [OpenMosh](https://github.com/zivavu/OpenMosh). You load a photo or a video, press Mosh until you like the result and save it as a PNG. It has 61 of OpenMosh's effects and takes up about 300 rows. If you don't have a picture handy, it makes album covers for the songs it's stored in.

```powershell
node src/site.mjs preview openmosh-lite/site
node src/site.mjs publish "https://open.spotify.com/playlist/..." openmosh-lite/site
```

Publishing replaces whatever site was in the playlist. The old site's rows stay behind and slow down every visit, so run `compact yes` in the shell afterwards.

The effects are taken straight from OpenMosh's source. To rebuild the page after a change, you need Bun and a checkout of OpenMosh next to this repo (or `OPENMOSH` set to its folder). Then run `bun openmosh-lite/build.ts`.

### The music player

The site in `chiptune/` plays *In the Hall of the Mountain King* from the titles of fake songs. Try it with `node src/site.mjs preview chiptune`, and publish it by adding `chiptune` after the playlist link.

Each file in `chiptune/song/` is one row. Files like `lead-a.txt` hold 16 notes, where `F#4` is a note, `Bm4` and `DM4` are minor and major chords, `-` holds the last note and `.` is silence. Drums use `k`, `s`, `h` and `x`. Files like `part-1.txt` say which of the others to play, and how fast.

## Format

| Field | Holds |
|---|---|
| Artist | key |
| Title | a chunk of the value, as JSON |
| Album | `spodb1`, put or delete, write id, chunk number, checksum |
| Duration | sequence number |

The playlist is an append-only log and the highest sequence number wins. A write counts only when all its rows are present and the checksum matches, so readers never see half a value. Rows SpoDB did not write are ignored.

## Compaction

Overwritten and deleted rows stay in the playlist until you run `compact yes`. It removes only rows SpoDB wrote and no longer needs, for good.

Local files can only be removed by position, so `compact` saves the playlist to `backups/` first, removes a single row as a trial, and re-reads the playlist after every request. If anything looks unexpected, it stops. Do not edit the playlist while it runs. 

To undo it, run `restore backups/<file>`. It adds back only the rows that are missing, because Spotify stops to ask when a paste contains items the playlist already has. If you ever see that question, choose "Add new ones". Repeated items in the backup are restored once. Where a key was deleted and compacted since, the backup's value returns.

## Limits

- Spotify silently cuts each field at 200 UTF-8 bytes ([measured](experiment/README.md)). Keys can be 200 bytes; values are split across rows, up to 999 rows (about 200 KB). The largest value tried on real Spotify is 93 rows.
- Every refresh and write reads the whole playlist, 100 rows per request.
- If two people write the same key at once, the later row wins.
- Nothing is encrypted, and anyone who can open the playlist can read it.

Tests: `node --test src/spodb.test.mjs src/compact.test.mjs src/site.test.mjs experiment/probe.test.mjs`
