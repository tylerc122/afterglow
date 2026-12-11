# Afterglow

A lighter, prettier Spotify client for the Mac.

<img src="docs/readme/your-week.png" alt="Afterglow's Your week page, a mix of new songs with the reason each one's there, the whole window lit in the colors of the album that's playing" width="100%">

I built it because the real app takes a second to load everything and I wanted it to look nicer. Whatever's playing lights the whole window in the colors of its cover, and it fades over when the song changes. It uses about half the CPU and memory Spotify does.

Unofficial, not affiliated with Spotify. You need Premium and your own Spotify developer app to run it.

## What's in it

- **Instant.** Your library lives on disk and loads before the first paint, so opening a playlist takes about 20ms, art included, and it syncs with Spotify in the background.
- **Your week.** My own Discover Weekly, since Spotify won't hand theirs to other apps anymore. A mix for each corner of your taste, mostly artists you've never played, built from ListenBrainz and your own listening, with why each song's there. What you love or skip shapes next week.
- **Your profile.** Top artists and songs over 4 weeks, 6 months and a year, plus ten years of stats if you drop in your Extended Streaming History export.
- **Discover.** Music people on Hacker News keep recommending, ranked by how many different people brought it up.
- **Actually random shuffle**, Spotify Connect, ⌘K for everything, and a full-screen now playing view.

<p>
<img src="docs/readme/profile.png" alt="The profile page: top artist of the last four weeks, top artists with how they're moving, and top songs" width="49%">
<img src="docs/readme/now-playing.png" alt="Full-screen now playing, the album art big on the left and the window glowing in its colors" width="49%">
</p>

## Performance

Both apps playing music in the background, sampled with `top` every 5 seconds for 5 minutes on an Apple Silicon MacBook:

|               | Afterglow | Spotify  |
| ------------- | --------- | -------- |
| CPU, average  | 3.5%      | 7.0%     |
| CPU, peak     | 5.0%      | 35.6%    |
| Energy impact | 3.5       | 7.1      |
| RAM           | 584 MB    | 1,031 MB |

The first version sat at ~80% CPU and grew to 3 GB over an afternoon, so getting here meant throttling the glow to ~15fps (and stopping it in the background), making the progress bar a compositor animation that only changes a few times a second, and animating `transform` instead of `height` on the equalizer bars, which was leaking about 40 MB a minute. Then memory, where the progress bar kept the GPU awake and holding ~200 MB even with the window buried, so now it sits still and gets nudged every few seconds when the window isn't focused.

## Running it

It runs on [castlabs' Electron build](https://github.com/castlabs/electron-releases), which ships the Widevine DRM Spotify's player needs.

1. Make an app at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) with `http://127.0.0.1:5173/callback` as a redirect URI, Web API and Web Playback SDK checked, and yourself added under User Management.
2. Copy `.env.example` to `.env.local` and paste in your client ID, then `npm install` (Node 20+).
3. Sign up for castlabs' free VMP signing, since Spotify's license server refuses unsigned builds:

   ```sh
   python3 -m venv .venv-evs
   .venv-evs/bin/pip install castlabs-evs
   .venv-evs/bin/evs-account signup
   ```

4. `./scripts/package-mac.sh` builds, signs and codesigns `release/Afterglow.app`.

For development, run `npm run dev` and `npm run app:dev` side by side, and `npm test` for the tests.

For your profile's long-term stats and Your week, put the zips from Spotify's Extended Streaming History export in `~/Spotify Data` (or set `AFTERGLOW_HISTORY_DIR`). Your data stays on your Mac, the app only talks to Spotify, MusicBrainz and ListenBrainz (and my site, to show what I'm playing, but only with a secret you won't have).

## Stack

Electron, Vite, React 18, TypeScript, zustand, Dexie and plain CSS.

## License

MIT
