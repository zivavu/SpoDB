# SpoDB feasibility probe

Can a Spotify playlist store arbitrary data in local-file entries? This finds out:

- whether the desktop app accepts pasted, hand-made `spotify:local:` rows
- how long a title, artist or album can get
- whether Unicode, JSON, base64 and whitespace survive
- whether duplicates, order and odd durations are kept

Needs Windows and Node 22. There is nothing to install.

## 1. Paste test

Create an **empty throwaway playlist** in the Spotify desktop app, open it, then run this from the project root:

```powershell
node experiment/probe.mjs run
```

It walks you through each batch: paste into Spotify, copy the rows back out, press Enter. It replaces your clipboard contents. Keep the playlist sorted by "Custom order".

If neither paste form works, it stops after two short attempts. Go to step 2. Otherwise skip to step 3.

## 2. Fallback: real files

This makes silent 5-second MP3s with the same payloads in their tags (needs `ffmpeg`):

```powershell
node experiment/probe.mjs files
```

In Spotify, go to Settings > Local Files, add the `experiment/audio` folder, and add those tracks to an empty playlist. Then:

```powershell
node experiment/probe.mjs check
```

## 3. Check Spotify's servers

Steps 1 and 2 only show what the desktop app holds. This shows what was actually stored, so it is the result that counts.

1. Create an app at <https://developer.spotify.com/dashboard> with the redirect URI `http://127.0.0.1:8888/callback` and Web API access. This needs Premium.
2. Set its Client ID. No client secret is needed.

```powershell
$env:SPOTIFY_CLIENT_ID = "your-client-id"
```

3. In the same terminal, pass the playlist's link:

```powershell
node experiment/probe.mjs api "https://open.spotify.com/playlist/..."
```

It asks only for read access to your playlists, and the token is never saved.

## Reading the results

| Status | Meaning |
|---|---|
| `OK` | Came back identical |
| `CHANGED` | Arrived, but altered; the line below says how |
| `MISSING` | Never arrived |

`check` and `api` always use the most recent run. Full results are in `experiment/results/<run>.json`.

Tests: `node --test experiment/probe.test.mjs`
