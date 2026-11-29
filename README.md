# TIDAL for Homey

Unofficial Homey Pro app (SDK 3) that brings your TIDAL library to Homey and plays it on HEOS speakers (Marantz, Denon, HEOS). Work in progress.

## Features

- **TIDAL login** from the app settings (OAuth with PKCE, opens in the browser; tokens refresh automatically)
- **TIDAL device**: one player you point at any HEOS speaker on the network
  - Speaker picker, playback controls, volume, now playing with album art and progress
  - Pickers for your playlists, mixes and favorite albums, and an "Up next" queue picker
- **TIDAL widget** for dashboards: Home, Search, Collection and Queue, album/playlist/mix and artist pages,
  mini player and a Now Playing screen with like, shuffle, repeat, volume and speaker switching

## How it works

| Part | Used for |
|---|---|
| TIDAL API (`openapi.tidal.com/v2`) | your playlists, mixes, favorites, search, artist and album pages, likes |
| HEOS CLI (local, port 1255) | playback on the selected speaker |
| mDNS `_heos-audio._tcp` | finding HEOS speakers |

HEOS uses TIDAL's own ids (`LIBPLAYLIST-<uuid>`, `LIBALBUM-<id>`, track `mid`), so anything found through the TIDAL API
can be queued directly. Mixes have no HEOS container, so their tracks are queued one by one.

TIDAL limits API requests for third-party apps; the app spaces requests out, retries when asked to slow down, and keeps
the library in memory (refreshed every 30 minutes).

## Development

Copy `env.json.example` to `env.json` and fill in the client ID from developer.tidal.com (redirect URI
`https://callback.athom.com/oauth2/callback`). The login uses PKCE, so no client secret is needed or shipped.
`env.json` is not committed.

```bash
homey app validate --level publish
homey app run --remote
```
