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

## 4. Can you read someone else's playlist?

A site hub would need this. You need a second Spotify account, such as a friend's, and the `SPOTIFY_CLIENT_ID` from step 3.

1. Get five test rows. They go on your clipboard and into `experiment/results/other-account-rows.txt`, so you can send them to your friend:

```powershell
node experiment/other-account.mjs rows
```

2. On the other account, make an empty playlist in the Spotify desktop app, paste the rows into it and make the playlist public. Don't add your own account as a collaborator, or the test proves nothing.
3. Sign in with your own account and check the playlist:

```powershell
node experiment/other-account.mjs check "https://open.spotify.com/playlist/..."
```

## Reading the results

| Status | Meaning |
|---|---|
| `OK` | Came back identical |
| `CHANGED` | Arrived, but altered; the line below says how |
| `MISSING` | Never arrived |

`check` and `api` always use the most recent run. Full results are in `experiment/results/<run>.json`.

Tests: `node --test experiment/probe.test.mjs experiment/other-account.test.mjs`
