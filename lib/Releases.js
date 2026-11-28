'use strict';

const CHECK_MS = 6 * 60 * 60 * 1000;
const MAX_ARTISTS = 60; // keep API use modest: one request per artist per check
const RECENT_DAYS = 30;
const SEEN_KEY = 'seen_releases';
const TYPE_NAMES = { ALBUM: 'Album', EP: 'EP', SINGLE: 'Single' };

/**
 * Watches the user's favorite artists for new releases. The first check only records what exists,
 * so it does not announce an artist's whole back catalog. Emits via `onRelease(release)`.
 */
class Releases {

  constructor({
    homey, catalog, tidal, log, onRelease,
  }) {
    this.homey = homey;
    this.catalog = catalog;
    this.tidal = tidal;
    this.log = log || (() => {});
    this.onRelease = onRelease;
    this._timer = homey.setInterval(() => this.check().catch((err) => this.log('Release check failed:', err.message)), CHECK_MS);
    // First check a few minutes after start, when the library has loaded.
    this._first = homey.setTimeout(() => this.check().catch((err) => this.log('Release check failed:', err.message)), 5 * 60 * 1000);
  }

  async check() {
    if (!this.tidal.connected) return;
    const seen = this.homey.settings.get(SEEN_KEY) || {};
    const firstRun = Object.keys(seen).length === 0;
    const artists = (await this.catalog.artists()).slice(0, MAX_ARTISTS);
    const cutoff = Date.now() - RECENT_DAYS * 24 * 3600 * 1000;
    let found = 0;
    for (const artist of artists) {
      let detail;
      try {
        const res = await this.tidal.get(`/artists/${artist.id}/relationships/albums`, {
          include: 'albums,albums.coverArt', countryCode: this.catalog.country,
        });
        const inc = this.catalog.constructor.index(res.included);
        detail = (res.data || []).map((r) => inc.get(`albums:${r.id}`)).filter(Boolean)
          .map((a) => this.catalog.constructor.album(a, inc));
      } catch (err) {
        this.log(`Releases for ${artist.title} failed:`, err.message);
        continue;
      }
      const known = new Set(seen[artist.id] || []);
      for (const album of detail) {
        if (known.has(album.id)) continue;
        known.add(album.id);
        const recent = album.releaseDate && Date.parse(album.releaseDate) >= cutoff;
        if (!firstRun && seen[artist.id] && recent) {
          found++;
          this.onRelease({
            artist: artist.title,
            title: album.title,
            type: TYPE_NAMES[album.albumType] || 'Album',
            image: album.image,
            id: album.id,
          });
        }
      }
      seen[artist.id] = [...known].slice(-200);
    }
    this.homey.settings.set(SEEN_KEY, seen);
    this.log(`Release check: ${artists.length} artists${firstRun ? ' (first run, nothing announced)' : `, ${found} new`}`);
  }

  destroy() {
    this.homey.clearInterval(this._timer);
    this.homey.clearTimeout(this._first);
  }

}

module.exports = { Releases };
