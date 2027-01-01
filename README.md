# SpoDB

A database that lives in a Spotify playlist.

Spotify lets you put local files in a playlist, but it only remembers their names. So the song doesn't have to exist, and you can call it whatever you want. SpoDB calls it your data.

It also hosts websites. <https://spodb-hub.fly.dev> is a whole gallery of apps stored in people's playlists, and yes, its front page is a playlist too. A full one (10,000 songs) holds about 1.5 MB, so Spotify is now a floppy disk.

There's a video about it too: [I use Spotify to host websites](https://www.youtube.com/watch?v=VfhTuzxmZ3Q).

## Run it

You need Windows, Node 22, the Spotify desktop app and a Client ID:

1. Make an app at <https://developer.spotify.com/dashboard> (this part needs Premium). Set the redirect URI to `http://127.0.0.1:8888/callback` and turn on Web API access.
2. Put its Client ID in a file called `.env` next to this README. Ignore the client secret, you don't need it.

    ```
    SPOTIFY_CLIENT_ID=your-client-id
    ```

Then open a playlist:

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

Spotify's API can read local files but can't add them. So to write something, SpoDB opens the playlist in the desktop app, brings the window to the front and presses Ctrl+V for you. Hands off the keyboard and mouse for those few seconds. It uses your clipboard, so whatever you had there is gone.

Afterwards it checks that the songs really landed. If they didn't, it asks you to paste them yourself. With `--manual` you always do the pasting.

## Host a website on Spotify

There's a starter site in `site/`. Try it without touching Spotify:

```powershell
node src/site.mjs preview
```

Put it in a playlist:

```powershell
node src/site.mjs publish "https://open.spotify.com/playlist/..."
```

And serve it from there, at <http://127.0.0.1:3000>:

```powershell
node src/site.mjs serve "https://open.spotify.com/playlist/..."
```

There's no cache. Every request reads the whole playlist from Spotify, so whatever you publish is live on the next reload. If Spotify goes down or gets tired of you, visitors get a 503 until it's back.

Publishing again only uploads the files that changed, then clears out the old copies (see [Cleaning up](#cleaning-up)). Files you deleted from the folder disappear from the site too. Each file gets compressed, and can be up to about 750 KB after that.

A few extras:

- `PORT` and `HOST` change where the server listens.
- A page can fetch `/_spodb.json?path=/index.html` to see the songs it's made of.
- A `.txt` file that fits in one song isn't compressed, so you can read it right in the track title.
- Put `<script type="application/json" data-spodb="/song/"></script>` in a page and the server fills it with every text file from that folder, the playlist link and the number of songs.

### OpenMosh Lite

`openmosh-lite/site/` is a small version of [OpenMosh](https://github.com/zivavu/OpenMosh) with 61 of its effects, in about 300 songs. Load a photo or a video, press Mosh until it looks good, save it as a PNG. Without a picture, it makes album covers for the songs it's stored in.

```powershell
node src/site.mjs preview openmosh-lite/site
node src/site.mjs publish "https://open.spotify.com/playlist/..." openmosh-lite/site
```

Publishing replaces whatever site was in that playlist.

To rebuild it, you need Bun and a checkout of OpenMosh next to this repo (or `OPENMOSH` pointing at it). Then run `bun openmosh-lite/build.ts`.

### The music player

`chiptune/` plays *In the Hall of the Mountain King* from the titles of songs that don't exist. Finally, some music on Spotify.

```powershell
node src/site.mjs preview chiptune
```

To publish it, add `chiptune` after the playlist link.

Each file in `chiptune/song/` is one song. Files like `lead-a.txt` hold 16 notes: `F#4` is a note, `Bm4` and `DM4` are minor and major chords, `-` holds the last note and `.` is silence. Drums are `k`, `s`, `h` and `x`. Files like `part-1.txt` say what to play together, and how fast.

## The hub

A gallery of apps, each stored in its author's own playlist. Try it without Spotify:

```powershell
node src/hub.mjs preview
```

You don't need a Client ID to add an app. Paste some HTML or a link to a website, and the hub turns it into songs. Copy them, paste them into a new public playlist, send the hub the link. Done, you're hosted on Spotify. Big apps come in a few parts, and you paste them one after another.

What fits:

- One page, up to 5,000 songs, with its scripts and styles inside. Images, fonts, styles, sound and video can come from any https address, and scripts from a few popular CDNs (`SCRIPT_SITES` in `src/hub.mjs`).
- If you paste a link, the hub grabs that one page and packs its scripts and styles into it. Big sites won't fit, and sites that load data from a server won't work, because apps can't use `fetch`.
- Or just a picture. Your browser shrinks it first, which also drops hidden stuff like the location your phone saves in photos.

| Picture size | Longest side | Songs for a typical photo |
|---|---|---|
| Small | 480 px | 30 to 70 |
| Medium | 960 px | 65 to 240 |
| Large | 1600 px | 130 to 700 |

GIFs keep moving up to about 750 KB. Bigger ones freeze on the first frame.

### Run your own hub

Make a playlist for it, put the front page in and start it:

```powershell
node src/hub.mjs front "https://open.spotify.com/playlist/..."
node src/hub.mjs serve "https://open.spotify.com/playlist/..."
```

Run `front` again whenever you change `hub/index.html`. If the playlist has no front page, or Spotify takes over three seconds when the hub has just started, visitors get the hub's own copy.

The list of apps you've checked goes in the same playlist. If you want it in a separate one, give `serve` a second link, and use that one for `review` and `remove`. Don't make either of them collaborative, or anyone who can add songs can change your hub.

Apps show up as soon as someone sends them, and you can check them later:

```powershell
node src/hub.mjs waiting
node src/hub.mjs review "https://open.spotify.com/playlist/..."
```

`waiting` lists the unchecked ones, and `review` goes through them one by one. Keeping an app pastes a song or two into the list. You can skip all of this and the hub still works, but anyone can send anything, and it stops at 500 unchecked apps. Until you check them, they wait in `hub-queue.jsonl`.

To take an app down, run `node src/hub.mjs remove` with the playlist that has the list, then the app's. It can't come back until you run `node src/hub.mjs allow` with its link.

### Is it safe to open these?

Apps are other people's code, so they run in a sandbox. They can't touch the hub or each other, call other sites with `fetch` or save anything in your browser. The hub only downloads from public addresses, so nobody can use it to poke around your network.

If an author changes their playlist, the new version goes live by itself and lands on the list to check again. The hub won't notice changes to things the app loads from elsewhere, like an image or a CDN script with no version in its address. The review shows the addresses it finds in the page, but scripts can load more while they run. And the sites an app loads from can see its visitors' IP addresses.

### Put the hub online

`fly.toml` and `Dockerfile` put it on [Fly.io](https://fly.io). You need `flyctl` (`winget install Fly-io.flyctl`, then open a new terminal) and an account with a card, because without one Fly stops the hub after five minutes. It should cost about $4 a month, and the free plan covers the first $5.

1. Pick a name. If it isn't `spodb-hub`, change it in `fly.toml` too. Then add two lines to `.env`:

    ```
    HUB_SERVER=https://spodb-hub.fly.dev
    HUB_KEY=your-key
    ```

    This makes a good key: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

2. Create the app, give it the key and start it:

    ```powershell
    flyctl auth login
    flyctl apps create spodb-hub
    (Select-String "^HUB_KEY=" .env).Line | flyctl secrets import
    flyctl deploy --ha=false
    ```

3. Sign it in to Spotify from your computer:

    ```powershell
    node src/hub.mjs login "https://open.spotify.com/playlist/..."
    ```

4. If you want the list of checked apps in its own playlist, tell the hub which one. Apps on the old list don't move, so they have to be sent again.

    ```powershell
    node src/hub.mjs apps "https://open.spotify.com/playlist/..."
    ```

With `HUB_SERVER` in `.env`, the commands talk to the server. It knows its own playlists, so the only link you ever give is the app's:

```powershell
node src/hub.mjs waiting
node src/hub.mjs review
node src/hub.mjs review "https://open.spotify.com/playlist/..."
node src/hub.mjs remove "https://open.spotify.com/playlist/..."
node src/hub.mjs allow "https://open.spotify.com/playlist/..."
node src/hub.mjs front
```

You still run them on your computer, because only the desktop app can paste songs. And after changing `hub/index.html`, run `front`. `flyctl deploy` only updates the backup copy.

Good to know:

- Keep `HUB_KEY` to yourself. Anyone who has it can see the unchecked apps and take any app down.
- The server keeps the unchecked apps, the removed ones and a Spotify sign-in on its disk. The sign-in can read your playlists, even private ones, but can't change them.
- The sign-in runs out after 180 days. `review` starts reminding you to `login` again when there are less than 30 left.
- Every visit reads from Spotify, and it all counts against your one account. If Spotify starts refusing, raise `KEEP_SECONDS` in `fly.toml`. It's 0 now, and if you delete it, the hub keeps things for five minutes.
- The hub also remembers the last copy of everything, but only shows it when Spotify doesn't answer.

## Read a playlist offline

`reader/spodb-reader.html` opens apps straight from a playlist, without the API, a server or a Client ID. It's a single file that works without internet, so you can send it to a friend. The hub has it at `/reader` too.

1. Open the playlist in the Spotify desktop app and click any song.
2. Press Ctrl+A, then Ctrl+C. That copies a link for every song, and the whole page is in those links.
3. Open the reader in a browser and press Ctrl+V.

It shows everything else in the playlist too, and can save the page or the list of songs. Pages run in the same sandbox as on the hub. If a page loads images, fonts or scripts from other sites, those still need the internet.

If you change anything in `reader/src`, `src/uri.mjs`, `src/log.mjs` or `src/picture.mjs`, rebuild it with `node reader/build.mjs`.

## How it works

Every song is one piece of a file:

| Field | Holds | Example |
|---|---|---|
| Title | the data, up to 200 bytes of JSON | `{"br":"G6kZAOTs...` |
| Artist | the key, or the file name | `site:/index.html` |
| Album | how to put it back together | `spodb2 p 0cb50245 1/51 8bf66030` |
| Duration | the version, highest wins | `7` |

The album says it's a SpoDB song, put or delete (`p` or `d`), which write it's from, which piece it is, and a checksum.

New versions go at the end of the playlist. SpoDB ignores a write until every piece is there and the checksum matches, so you never get half a website. It ignores your normal songs too, so they can stay.

Older songs say `spodb1` and count from 0. They still work, and publishing the site or the front page again replaces them.

## Cleaning up

Old versions stay in the playlist until something removes them. `publish`, `front`, `review` and `remove` do that by themselves. In the shell, `compact` tells you how many dead songs there are and `compact yes` deletes them for good.

Spotify only removes local files by position, which makes it really easy to delete the wrong song. So SpoDB saves a backup to `backups/`, tries a single song first and reads the playlist again after every step. If anything looks off, it stops. Don't touch the playlist while it's running.

To undo it, run `restore backups/<file>` in the shell. It only adds what's missing. If Spotify asks about duplicates, choose "Add new ones". Two quirks: a song that was in the backup several times comes back once, and a key you deleted after the backup comes back from the dead.

## Limits

- Spotify cuts every field at 200 bytes without telling you. That's the limit for a key. Longer values get split, up to 5,000 songs (about 1 MB). The biggest one tried on real Spotify took 282.
- Spotify ignores a paste that's too big, and doesn't tell you. 120 KB still works and 142 KB doesn't, which is somewhere above 400 full songs. SpoDB splits bigger ones into parts by itself.
- Every read and every write loads the whole playlist, 100 songs per request.
- If two people write the same key at once, the later song wins.
- Nothing is encrypted. If someone can open the playlist, they can read your data.

Run the tests with `node --test`.

## License

[MIT](LICENSE). The Archivo font in `openmosh-lite/` is under the SIL Open Font License.

SpoDB isn't affiliated with Spotify. They'd probably have questions.
