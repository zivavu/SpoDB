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

## Limits

- Spotify silently cuts each field at 200 UTF-8 bytes ([measured](experiment/README.md)). Keys can be 200 bytes; values are split across rows, up to 100 rows (about 20 KB).
- Every refresh and write reads the whole playlist, 100 rows per request.
- Overwritten and deleted rows stay in the playlist. There is no compaction yet.
- If two people write the same key at once, the later row wins.
- Nothing is encrypted, and anyone who can open the playlist can read it.

Tests: `node --test src/spodb.test.mjs experiment/probe.test.mjs`
