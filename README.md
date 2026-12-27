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

- Spotify silently cuts each field at 200 UTF-8 bytes ([measured](experiment/README.md)). Keys can be 200 bytes; values are split across rows, up to 100 rows (about 20 KB).
- Every refresh and write reads the whole playlist, 100 rows per request.
- If two people write the same key at once, the later row wins.
- Nothing is encrypted, and anyone who can open the playlist can read it.

Tests: `node --test src/spodb.test.mjs src/compact.test.mjs experiment/probe.test.mjs`
