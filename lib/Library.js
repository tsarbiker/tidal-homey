'use strict';

const { EventEmitter } = require('events');

const TIDAL_SID = 10; // HEOS music source id for TIDAL
const REFRESH_MS = 30 * 60 * 1000;
const MIX_ID = /^[0-9a-f]{30}$/i; // mixes have 30-hex ids; user playlists are UUIDs

/** HEOS add_to_queue modes. */
const QUEUE_MODES = {
  replace: 4, now: 1, next: 2, end: 3,
};

const naturalSort = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/**
 * The user's TIDAL library (playlists, mixes, favorite albums) and playback of TIDAL items on HEOS.
 * HEOS addresses TIDAL content by TIDAL's own ids: LIBPLAYLIST-<uuid>, LIBALBUM-<id>, track mid <id>.
 * Mixes have no HEOS container, so their tracks are queued one by one.
 */
class Library extends EventEmitter {

  constructor({
    tidal, catalog, homey, log,
  }) {
    super();
    this.tidal = tidal;
    this.catalog = catalog;
    this.homey = homey;
    this.log = log || (() => {});
    this.playlists = [];
    this.mixes = [];
    this.albums = [];
    this._timer = homey.setInterval(() => this.refresh().catch(() => {}), REFRESH_MS);
  }

  get country() {
    return (this.tidal.auth && this.tidal.auth.country) || 'US';
  }

  async refresh() {
    if (!this.tidal.connected) {
      this.playlists = []; this.mixes = []; this.albums = [];
      this.catalog.clearCache();
      this.emit('change');
      return;
    }
    try {
      await this.catalog.refreshCollections();
      const toItem = (i) => ({ id: i.id, name: i.title, kind: i.kind });
      const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      this.playlists = (await this.catalog.playlists()).map(toItem).sort(byName);
      this.mixes = (await this.catalog.mixes()).map(toItem);
      this.albums = (await this.catalog.albums()).map(toItem).sort(byName);
      this.log(`Library: ${this.playlists.length} playlists, ${this.mixes.length} mixes, ${this.albums.length} albums`);
      this.emit('change');
    } catch (err) {
      this.log('Library refresh failed:', err.message);
      throw err;
    }
  }

  /** Tracks of a mix (or any TIDAL playlist) with their album ids, as HEOS needs them. */
  async tracksOf(playlistId) {
    const { data, included } = await this.tidal.getAll(
      `/playlists/${playlistId}/relationships/items`,
      { include: 'items.albums', countryCode: this.country },
      500,
    );
    const tracks = new Map(included.filter((x) => x.type === 'tracks').map((x) => [x.id, x]));
    // Skip tracks TIDAL cannot stream (shown greyed out in the TIDAL app); HEOS refuses them.
    const streamable = (t) => {
      const avail = t.attributes && t.attributes.availability;
      return Array.isArray(avail) && avail.includes('STREAM');
    };
    return data
      .filter((x) => x.type === 'tracks' && tracks.has(x.id) && streamable(tracks.get(x.id)))
      .map((x) => {
        const albumRel = tracks.get(x.id).relationships && tracks.get(x.id).relationships.albums;
        const albumId = albumRel && albumRel.data && albumRel.data[0] && albumRel.data[0].id;
        return albumId ? { trackId: x.id, albumId } : null;
      })
      .filter(Boolean);
  }

  /**
   * Play a TIDAL item on a HEOS player. `heos` is a HeosConnection to the speaker,
   * `kind` is playlist | album | mix | artist | track, `mode` a key of QUEUE_MODES,
   * `index` the track to start from within a playlist, album, mix or artist's top tracks.
   */
  async play(heos, kind, id, { mode = 'replace', index = 0, albumId = null } = {}) {
    const aid = QUEUE_MODES[mode] || QUEUE_MODES.replace;
    // Replacing the queue cancels tracks still being added for an earlier mix or artist.
    if (aid === QUEUE_MODES.replace) this._queueRun = (this._queueRun || 0) + 1;
    if (kind === 'track') {
      if (!albumId) throw new Error('Track has no album');
      await heos.player('browse/add_to_queue', {
        sid: TIDAL_SID, cid: `LIBALBUM-${albumId}`, mid: id, aid: mode === 'replace' ? QUEUE_MODES.now : aid,
      });
      return;
    }
    if (kind === 'playlist' || kind === 'album') {
      const cid = kind === 'playlist' ? `LIBPLAYLIST-${id}` : `LIBALBUM-${id}`;
      await heos.player('browse/add_to_queue', { sid: TIDAL_SID, cid, aid });
      if (index > 0 && aid === QUEUE_MODES.replace) {
        // The queue now holds the whole list; give HEOS a moment, then jump to the chosen track.
        await new Promise((r) => setTimeout(r, 800));
        await heos.player('player/play_queue', { qid: index + 1 }).catch((err) => this.log('Jump in queue failed:', err.message));
      }
      return;
    }
    if (kind === 'mix') {
      await this.playTracks(heos, await this.tracksOf(id), { mode, index });
      return;
    }
    if (kind === 'artist') {
      const detail = await this.catalog.artistDetail(id);
      const tracks = detail.tracks.filter((t) => t.albumId && t.streamable !== false).map((t) => ({ trackId: t.id, albumId: t.albumId }));
      await this.playTracks(heos, tracks, { mode, index });
      return;
    }
    throw new Error(`Unknown item type ${kind}`);
  }

  /** Queue a list of { trackId, albumId } starting at `index`; the first one starts right away. */
  async playTracks(heos, tracks, { mode = 'replace', index = 0 } = {}) {
    const list = tracks.slice(index);
    if (!list.length) throw new Error('Nothing playable here right now.');
    const aid = QUEUE_MODES[mode] || QUEUE_MODES.replace;
    const [first, ...rest] = list;
    await heos.player('browse/add_to_queue', {
      sid: TIDAL_SID, cid: `LIBALBUM-${first.albumId}`, mid: first.trackId, aid,
    });
    const followAid = aid === QUEUE_MODES.replace || aid === QUEUE_MODES.now ? QUEUE_MODES.end : aid;
    const run = this._queueRun || 0;
    (async () => {
      for (const t of followAid === QUEUE_MODES.next ? [...rest].reverse() : rest) {
        if ((this._queueRun || 0) !== run) {
          this.log('Stopped queueing: something else was started');
          return;
        }
        const add = () => heos.player('browse/add_to_queue', {
          sid: TIDAL_SID, cid: `LIBALBUM-${t.albumId}`, mid: t.trackId, aid: followAid,
        });
        try {
          await add();
        } catch (err) {
          // HEOS sometimes refuses an add while it is still busy with the previous one; retry once.
          await new Promise((r) => setTimeout(r, 1500));
          await add().catch((err2) => this.log(`Queueing track ${t.trackId} (album ${t.albumId}) failed: ${err2.message}`));
        }
      }
    })();
  }

  destroy() {
    this.homey.clearInterval(this._timer);
  }

}

module.exports = { Library, QUEUE_MODES, TIDAL_SID };
