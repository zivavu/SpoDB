# SpoDB

SpoDB is a key-value store that keeps its data in a Spotify playlist. Every row is a made-up "local file", and the data sits in its title, artist and album. It's a toy, so don't keep your only copy of anything in it.

A playlist can also hold a whole website. <https://spodb-hub.fly.dev> is a gallery of apps stored this way, and its own front page comes from a playlist too.

## Run

You need Windows, Node 22, the Spotify desktop app and a Client ID:

1. Create an app at <https://developer.spotify.com/dashboard>. This needs Premium. Give it the redirect URI `http://127.0.0.1:8888/callback` and Web API access.
2. Copy its Client ID into a file called `.env` next to this README. You don't need the client secret.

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

SpoDB reads through Spotify's Web API, but the API can't add local files. To write, it opens the playlist in the desktop app, brings the window to the front and presses Ctrl+V for you, then checks through the API that the rows arrived. This takes a few seconds and replaces whatever was on your clipboard, so keep your hands off the keyboard and mouse until it's done. If the paste fails, SpoDB asks you to do it, and with `--manual` you always do.

## Host a website from it

You can keep a website in the playlist too. There's a starter one in `site/`, and you can try it locally without Spotify:

```powershell
node src/site.mjs preview
```

Next, put it in the playlist. This pastes into Spotify like any other write, and skips files that haven't changed. Once the new files are in, it takes the old copies out of the playlist (see [Compaction](#compaction)):

```powershell
node src/site.mjs publish "https://open.spotify.com/playlist/..."
```

Then serve it from the playlist at <http://127.0.0.1:3000>:

```powershell
node src/site.mjs serve "https://open.spotify.com/playlist/..."
```

The server only needs read access, and it never keeps a copy of the site. Every request reads the whole playlist from Spotify, so changes show up on the next reload after you publish them. The price is at least one API request for each file a visitor loads, plus another for every further 100 rows in the playlist. If Spotify rate-limits you or goes down, visitors get a 503 page until it's back.

Set `PORT` and `HOST` if you want the server to listen somewhere else. A page can fetch `/_spodb.json?path=/index.html` to get the list of rows it's stored in.

SpoDB compresses each file before storing it, and the compressed file can be up to about 750 KB. If you delete a file from the folder, the next publish removes it from the site.

A `.txt` file small enough for one row isn't compressed, so you can read it right in the track title. If a page includes `<script type="application/json" data-spodb="/song/"></script>`, the server fills that tag with all the text files from the folder, which saves the page another request. It also adds the link to the playlist and the number of songs in it.

### OpenMosh Lite

`openmosh-lite/site/` is a small version of [OpenMosh](https://github.com/zivavu/OpenMosh). You load a photo or a video, press Mosh until you like the result and save it as a PNG. It has 61 of OpenMosh's effects and takes up about 300 rows. If you don't have a picture handy, it makes album covers for the songs it's stored in.

```powershell
node src/site.mjs preview openmosh-lite/site
node src/site.mjs publish "https://open.spotify.com/playlist/..." openmosh-lite/site
```

Publishing replaces whatever site was in the playlist.

The effects are taken straight from OpenMosh's source. To rebuild the page after a change, you need Bun and a checkout of OpenMosh next to this repo (or `OPENMOSH` set to its folder). Then run `bun openmosh-lite/build.ts`.

### The music player

The site in `chiptune/` plays *In the Hall of the Mountain King* from the titles of fake songs. Try it with `node src/site.mjs preview chiptune`, and publish it by adding `chiptune` after the playlist link.

Each file in `chiptune/song/` is one row. Files like `lead-a.txt` hold 16 notes, where `F#4` is a note, `Bm4` and `DM4` are minor and major chords, `-` holds the last note and `.` is silence. Drums use `k`, `s`, `h` and `x`. Files like `part-1.txt` say which of the others to play, and how fast.

## The hub

The hub is a gallery of apps that each live in their author's own playlist. Try it without Spotify:

```powershell
node src/hub.mjs preview
```

To add an app, you paste its HTML or a link to a public website, and the hub turns it into songs. You copy those, paste them into a new public playlist and send the hub its link. Nobody but the person running the hub needs a Client ID. The app has to be a single page, up to 5,000 songs long, with its own scripts and styles inside it. It can load images, fonts, styles, sound and video from any https address, and scripts from a few popular CDNs (`SCRIPT_SITES` in `src/hub.mjs`).

It can also be a single picture. The browser shrinks it before sending, which removes things like the location a phone adds to a photo, and lets you choose between three sizes:

| Size | Longest side | Songs for a typical photo |
|---|---|---|
| Small | 480 px | 30 to 70 |
| Medium | 960 px | 65 to 240 |
| Large | 1600 px | 130 to 700 |

Every 150 bytes of a picture take one song, so the limit of 5,000 songs is about 750 KB. A GIF keeps moving if it's smaller than that. Bigger ones become a still picture.

With a link, the hub downloads that one page and puts the site's scripts and styles inside it, including JavaScript modules. Images and fonts stay links to the original site. Big sites won't fit in a playlist. Sites that load data from a server while they run won't work, because apps can't use `fetch`. The hub only opens public addresses, so nobody can use it to look around your own network.

The hub's data is split between playlists:

| Playlist | Holds |
|---|---|
| The hub's | The front page |
| The list, which can be the same playlist | The apps you checked: name, author, number of songs, link and version |
| Each author's | One app |

The commands below are for a hub on your own computer. If yours is on a server, leave the hub's playlists out of them (see [Put the hub online](#put-the-hub-online)).

To run the hub, make a playlist for it and serve it:

```powershell
node src/hub.mjs serve "https://open.spotify.com/playlist/..."
```

The list goes in the same playlist unless you give `serve` the link to a second one. In that case, use the second one for `review` and `remove`.

This stores the front page, `hub/index.html`, in the hub's playlist. Run it again after every change to that file:

```powershell
node src/hub.mjs front "https://open.spotify.com/playlist/..."
```

Visitors get the hub's own copy if the playlist has no front page, or if Spotify doesn't answer within three seconds when the hub has just started. Don't make either playlist collaborative, because anyone who can add songs to them could then change the hub.

Apps are on the hub as soon as someone sends them. Until you check them they're in `hub-queue.jsonl`, not in a playlist, because only the Spotify desktop app can paste songs. This lists them, each with the commands to check it or take it down:

```powershell
node src/hub.mjs waiting
```

You don't have to check anything for the hub to work, but anyone can send anything, and up to 500 unchecked apps fit. To go through the apps, run `review`. For each one you get a link to try it, and keeping it pastes a row or two into the playlist with the list:

```powershell
node src/hub.mjs review "https://open.spotify.com/playlist/..."
```

To take an app down without going through the rest, run `node src/hub.mjs remove` with the playlist that has the list, then the app's. A removed playlist can't be sent again until you run `node src/hub.mjs allow` with its link.

Apps are other people's code, so they run in a sandbox. They can't reach the hub or each other, call other sites with `fetch`, or store anything in the browser. If the author changes the playlist, the new version goes up by itself and is on the list of things to check again. That doesn't cover what the page loads from elsewhere: an image, or a CDN script without a version in its address, can change later. The review lists the addresses it finds in the page's tags, but scripts can load more while they run. Sites an app loads from also see its visitors' IP addresses.

The hub reads everything from Spotify again on every visit. It only remembers the last copy for when Spotify doesn't answer. All visits count against one Spotify account, so a busy hub can run into its limits.

### Put the hub online

`fly.toml` and `Dockerfile` run the hub on [Fly.io](https://fly.io). You need an account with a card and the `flyctl` command (`winget install Fly-io.flyctl`, then open a new terminal). Without a card, Fly stops the hub after five minutes. The setup here should cost about $4 a month, and the free plan covers the first $5.

1. Pick a name for the hub. If it isn't `spodb-hub`, change it in `fly.toml` too. Then add two more lines to `.env`. For the key, use the output of `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

    ```
    HUB_SERVER=https://spodb-hub.fly.dev
    HUB_KEY=your-key
    ```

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

4. If you want the list of checked apps in a playlist of its own, tell the hub which one:

    ```powershell
    node src/hub.mjs apps "https://open.spotify.com/playlist/..."
    ```

    Apps on the old list aren't moved, so they have to be sent again.

While `HUB_SERVER` is in `.env`, `front`, `waiting`, `review`, `remove` and `allow` work with the hub on the server. It knows its own playlists, so leave them out:

```powershell
node src/hub.mjs waiting
node src/hub.mjs review
node src/hub.mjs review "https://open.spotify.com/playlist/..."
node src/hub.mjs remove "https://open.spotify.com/playlist/..."
node src/hub.mjs allow "https://open.spotify.com/playlist/..."
node src/hub.mjs front
```

`review` goes through every unchecked app, or just one if you add its link. `remove` and `allow` need the app's link. `remove` takes the app down at once, and only asks for Spotify if the app is in the list as well. After changing `hub/index.html`, run `front`, because `flyctl deploy` only updates the hub's own copy. You still run these on your computer, because only the Spotify desktop app can paste songs.

The server keeps the unchecked apps, the removed ones and a Spotify sign-in on its disk. The sign-in can read your playlists, private ones included, but can't change anything. Spotify ends it after 180 days, and `review` reminds you to run `login` again when less than 30 are left. Anyone with `HUB_KEY` can see the unchecked apps and take any app down, so keep it to yourself. On a server, `KEEP_SECONDS` in `fly.toml` sets how long the hub keeps what it reads. It's 0 now, so every visit reads from Spotify. Raise it if Spotify starts refusing requests. Without it, the hub keeps things for five minutes.

## Read a playlist offline

`reader/spodb-reader.html` opens apps and sites from a playlist without the Spotify API, a server or a Client ID. It's one file that works without the internet, so you can send it to anyone. The hub also has it at `/reader`.

1. Open the playlist in the Spotify desktop app and click any song in it.
2. Press Ctrl+A, then Ctrl+C. Spotify copies a link for every song, and the titles in those links hold the page.
3. Open the reader in a browser and press Ctrl+V.

It also shows the other files and values in the playlist, and can save the page or the list of songs for later. Pages run in the same sandbox as on the hub. Images, fonts and scripts that a page loads from other sites still need the internet.

After changing anything in `reader/src`, `src/uri.mjs` or `src/log.mjs`, build the file again with `node reader/build.mjs`.

## Format

| Field | Holds |
|---|---|
| Artist | key |
| Title | a chunk of the value, as JSON |
| Album | `spodb2`, put or delete, write id, chunk number (like `1/51`), checksum |
| Duration | sequence number |

The playlist is an append-only log, and the row with the highest sequence number wins. SpoDB ignores a write until all its rows are there and the checksum matches, so you never read half a value. It also ignores any rows it didn't write.

Older rows say `spodb1` and count their chunks from 0. SpoDB still reads them, and publishing the site or the front page again replaces them.

## Compaction

In the shell, overwritten and deleted rows stay in the playlist until you run `compact yes`. That permanently removes the rows SpoDB wrote and no longer needs, and nothing else. Plain `compact` only tells you how many there are.

`site.mjs publish` and the hub's `front`, `review` and `remove` do the same by themselves after every update. If something goes wrong at that point, the update still counts, and the next one tries again.

Spotify only lets you remove local files by their position, which makes it easy to delete the wrong thing. So SpoDB first saves the playlist to `backups/`, tries removing a single row, and reads the playlist again after every request. If something doesn't look right, it stops. Don't edit the playlist while it's running.

To undo it, run `restore backups/<file>` in the shell. It only adds back the rows that are missing, because Spotify stops and asks when you paste something the playlist already has. If you do see that question, choose "Add new ones". An item that appears several times in the backup comes back once. If you deleted a key after making the backup and then compacted, restoring brings its old value back.

## Limits

- Spotify silently cuts each field at 200 UTF-8 bytes. A key can be up to 200 bytes. A longer value is split across rows, up to 5,000 of them (about 1 MB), though the largest one tried on real Spotify took 282. Spotify allows 10,000 songs in a playlist, so a new version still fits next to the old one.
- Every refresh and every write reads the whole playlist, 100 rows per request.
- If two people write the same key at once, the later row wins.
- Nothing is encrypted. Anyone who can open the playlist can read your data.

To run the tests: `node --test`

## License

SpoDB is under the [MIT license](LICENSE). The Archivo font in `openmosh-lite/` is under the SIL Open Font License.

SpoDB isn't affiliated with Spotify.
