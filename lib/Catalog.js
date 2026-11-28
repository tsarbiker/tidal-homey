'use strict';

const CACHE_MS = 5 * 60 * 1000; // detail pages and search
const COLLECTION_MS = 35 * 60 * 1000; // library lists, refreshed in the background every 30 min
const COLLECTIONS = ['playlists', 'mixes', 'albums', 'artists', 'tracks'];
const MIX_ID = /^[0-9a-f]{30}$/i;

/** ISO 8601 duration (PT3M25S) → seconds. */
function seconds(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(iso || '');
  return m ? (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Math.round(Number(m[3] || 0)) : 0;
}

/**
 * TIDAL catalog and library as small view models for the widget:
 * { kind, id, title, subtitle, image, albumId?, duration? }. Responses are cached for a few minutes.
 */
class Catalog {

  constructor({ tidal, log }) {
    this.tidal = tidal;
    this.log = log || (() => {});
    this._cache = new Map();
  }

  get country() {
    return (this.tidal.auth && this.tidal.auth.country) || 'US';
  }

  clearCache() {
    this._cache.clear();
  }

  async _cached(key, fn) {
    const hit = this._cache.get(key);
    const ttl = COLLECTIONS.includes(key) ? COLLECTION_MS : CACHE_MS;
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    // Share one in-flight load between callers (widget, pickers, background refresh).
    if (hit && hit.pending) return hit.pending;
    const pending = fn().then((value) => {
      this._cache.set(key, { at: Date.now(), value });
      if (this._cache.size > 200) this._cache.delete(this._cache.keys().next().value);
      return value;
    }, (err) => {
      if (hit && hit.value !== undefined) this._cache.set(key, hit);
      else this._cache.delete(key);
      throw err;
    });
    this._cache.set(key, { ...(hit || {}), at: hit ? hit.at : 0, pending });
    return pending;
  }

  _has(key) {
    const hit = this._cache.get(key);
    return Boolean(hit && hit.value !== undefined);
  }

  /** Reload the library lists in the background (keeps serving the old lists meanwhile). */
  async refreshCollections() {
    for (const key of COLLECTIONS) {
      const hit = this._cache.get(key);
      if (hit) this._cache.set(key, { ...hit, at: 0 });
    }
    await this.playlists();
    await this.mixes();
    await this.albums();
    await this.artists();
  }

  /** First page of a collection (one request), for when the full list is not loaded yet. */
  async _firstPage(path, include, map, type) {
    const res = await this.tidal.get(path, { include });
    const inc = Catalog.index(res.included);
    return (res.data || []).map((r) => inc.get(`${type}:${r.id}`)).filter(Boolean).map((x) => map(x, inc));
  }

  // ------------------------------------------------------------------ mapping helpers

  static index(included = []) {
    const map = new Map();
    for (const x of included) map.set(`${x.type}:${x.id}`, x);
    return map;
  }

  static rel(res, name) {
    const r = res && res.relationships && res.relationships[name];
    if (!r || !r.data) return [];
    return Array.isArray(r.data) ? r.data : [r.data];
  }

  /** Best artwork URL of about `size` px from an artworks relationship. */
  static image(res, relName, inc, size = 320) {
    const ref = Catalog.rel(res, relName)[0];
    const art = ref && inc.get(`artworks:${ref.id}`);
    const files = (art && art.attributes && art.attributes.files) || [];
    if (!files.length) return null;
    const sorted = [...files].sort((a, b) => (a.meta && a.meta.width) - (b.meta && b.meta.width));
    const pick = sorted.find((f) => f.meta && f.meta.width >= size) || sorted[sorted.length - 1];
    return pick.href;
  }

  static artistNames(res, inc) {
    return Catalog.rel(res, 'artists')
      .map((r) => inc.get(`artists:${r.id}`))
      .filter(Boolean)
      .map((a) => a.attributes.name)
      .join(', ');
  }

  static track(t, inc) {
    const a = t.attributes || {};
    const albumRef = Catalog.rel(t, 'albums')[0];
    const album = albumRef && inc.get(`albums:${albumRef.id}`);
    return {
      kind: 'track',
      id: t.id,
      title: a.version ? `${a.title} (${a.version})` : a.title,
      subtitle: Catalog.artistNames(t, inc),
      albumId: albumRef ? albumRef.id : null,
      album: album ? album.attributes.title : '',
      image: album ? Catalog.image(album, 'coverArt', inc, 160) : null,
      duration: seconds(a.duration),
      explicit: Boolean(a.explicit),
      streamable: Array.isArray(a.availability) && a.availability.includes('STREAM'),
    };
  }

  static album(al, inc) {
    const a = al.attributes || {};
    return {
      kind: 'album',
      id: al.id,
      title: a.title,
      subtitle: Catalog.artistNames(al, inc) || (a.releaseDate ? a.releaseDate.slice(0, 4) : ''),
      year: a.releaseDate ? a.releaseDate.slice(0, 4) : '',
      releaseDate: a.releaseDate || null,
      albumType: a.albumType || a.type || 'ALBUM',
      image: Catalog.image(al, 'coverArt', inc),
    };
  }

  static playlist(p, inc) {
    const a = p.attributes || {};
    const mix = MIX_ID.test(p.id);
    return {
      kind: mix ? 'mix' : 'playlist',
      id: p.id,
      title: a.name,
      subtitle: mix ? (a.description || 'Mix') : (a.numberOfItems ? `${a.numberOfItems} tracks` : (a.description || '')),
      image: Catalog.image(p, 'coverArt', inc),
    };
  }

  static artist(ar, inc) {
    return {
      kind: 'artist',
      id: ar.id,
      title: (ar.attributes && ar.attributes.name) || '',
      subtitle: 'Artist',
      image: Catalog.image(ar, 'profileArt', inc),
    };
  }

  // ------------------------------------------------------------------ library

  async playlists() {
    return this._cached('playlists', async () => {
      const { data, included } = await this.tidal.getAll('/userCollectionPlaylists/me/relationships/items', { include: 'items,items.coverArt' }, 1000);
      const inc = Catalog.index(included);
      return data.map((r) => inc.get(`playlists:${r.id}`)).filter(Boolean).map((p) => Catalog.playlist(p, inc));
    });
  }

  async mixes() {
    return this._cached('mixes', async () => {
      const out = [];
      for (const path of ['/userDiscoveryMixes/me', '/userNewReleaseMixes/me', '/userDailyMixes/me']) {
        try {
          let res;
          try {
            res = await this.tidal.get(path, { include: 'items,items.coverArt' });
          } catch (err) {
            res = await this.tidal.get(path, { include: 'items' });
          }
          const inc = Catalog.index(res.included);
          const d = Array.isArray(res.data) ? res.data[0] : res.data;
          for (const r of Catalog.rel(d, 'items')) {
            const p = inc.get(`playlists:${r.id}`);
            if (p) out.push({ ...Catalog.playlist(p, inc), kind: 'mix' });
          }
        } catch (err) {
          this.log(`Mixes from ${path} failed:`, err.message);
        }
      }
      const special = out.filter((m) => !/^My Mix \d/.test(m.title));
      const daily = out.filter((m) => /^My Mix \d/.test(m.title))
        .sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
      return [...special, ...daily];
    });
  }

  async albums() {
    return this._cached('albums', async () => {
      const { data, included } = await this.tidal.getAll('/userCollectionAlbums/me/relationships/items', { include: 'items,items.coverArt,items.artists' }, 1000);
      const inc = Catalog.index(included);
      return data.map((r) => inc.get(`albums:${r.id}`)).filter(Boolean).map((a) => Catalog.album(a, inc));
    });
  }

  async artists() {
    return this._cached('artists', async () => {
      const { data, included } = await this.tidal.getAll('/userCollectionArtists/me/relationships/items', { include: 'items,items.profileArt' }, 1000);
      const inc = Catalog.index(included);
      return data.map((r) => inc.get(`artists:${r.id}`)).filter(Boolean).map((a) => Catalog.artist(a, inc));
    });
  }

  async favoriteTracks() {
    return this._cached('tracks', async () => {
      const { data, included } = await this.tidal.getAll('/userCollectionTracks/me/relationships/items', {
        include: 'items,items.artists,items.albums,items.albums.coverArt', countryCode: this.country,
      }, 500);
      const inc = Catalog.index(included);
      return data.map((r) => inc.get(`tracks:${r.id}`)).filter(Boolean).map((t) => Catalog.track(t, inc));
    });
  }

  async home() {
    const mixes = await this.mixes();
    const playlists = await this.playlists();
    // Use the full lists when loaded; otherwise just the first page so Home opens quickly.
    const albums = this._has('albums') ? await this.albums()
      : await this._firstPage('/userCollectionAlbums/me/relationships/items', 'items,items.coverArt,items.artists', Catalog.album, 'albums');
    const artists = this._has('artists') ? await this.artists()
      : await this._firstPage('/userCollectionArtists/me/relationships/items', 'items,items.profileArt', Catalog.artist, 'artists');
    return {
      mixes, playlists, albums: albums.slice(0, 30), artists: artists.slice(0, 30),
    };
  }

  // ------------------------------------------------------------------ detail pages

  async playlistDetail(id) {
    return this._cached(`playlist:${id}`, async () => {
      const info = await this.tidal.get(`/playlists/${id}`, { include: 'coverArt', countryCode: this.country });
      const p = Array.isArray(info.data) ? info.data[0] : info.data;
      const head = Catalog.playlist(p, Catalog.index(info.included));
      const { data, included } = await this.tidal.getAll(`/playlists/${id}/relationships/items`, {
        include: 'items,items.artists,items.albums,items.albums.coverArt', countryCode: this.country,
      }, 300);
      const inc = Catalog.index(included);
      const tracks = data.filter((r) => r.type === 'tracks').map((r) => inc.get(`tracks:${r.id}`)).filter(Boolean)
        .map((t) => Catalog.track(t, inc));
      return { ...head, image: Catalog.image(p, 'coverArt', Catalog.index(info.included), 640) || head.image, tracks };
    });
  }

  async albumDetail(id) {
    return this._cached(`album:${id}`, async () => {
      const info = await this.tidal.get(`/albums/${id}`, { include: 'coverArt,artists', countryCode: this.country });
      const al = Array.isArray(info.data) ? info.data[0] : info.data;
      const headInc = Catalog.index(info.included);
      const head = Catalog.album(al, headInc);
      const { data, included } = await this.tidal.getAll(`/albums/${id}/relationships/items`, {
        include: 'items,items.artists', countryCode: this.country,
      }, 300);
      const inc = Catalog.index(included);
      const tracks = data.filter((r) => r.type === 'tracks').map((r) => inc.get(`tracks:${r.id}`)).filter(Boolean)
        .map((t) => ({ ...Catalog.track(t, inc), albumId: id, image: head.image }));
      const artistRef = Catalog.rel(al, 'artists')[0];
      return {
        ...head,
        image: Catalog.image(al, 'coverArt', headInc, 640) || head.image,
        artistId: artistRef ? artistRef.id : null,
        subtitle: [head.subtitle, head.year].filter(Boolean).join(' · '),
        tracks,
      };
    });
  }

  async artistDetail(id) {
    return this._cached(`artist:${id}`, async () => {
      const info = await this.tidal.get(`/artists/${id}`, { include: 'profileArt', countryCode: this.country });
      const ar = Array.isArray(info.data) ? info.data[0] : info.data;
      const head = Catalog.artist(ar, Catalog.index(info.included));
      const top = await this.tidal.get(`/artists/${id}/relationships/tracks`, {
        include: 'tracks,tracks.albums,tracks.albums.coverArt,tracks.artists', countryCode: this.country, collapseBy: 'FINGERPRINT',
      });
      const topInc = Catalog.index(top.included);
      const tracks = (top.data || []).map((r) => topInc.get(`tracks:${r.id}`)).filter(Boolean).map((t) => Catalog.track(t, topInc));
      const alb = await this.tidal.get(`/artists/${id}/relationships/albums`, {
        include: 'albums,albums.coverArt', countryCode: this.country,
      });
      const albInc = Catalog.index(alb.included);
      const albums = (alb.data || []).map((r) => albInc.get(`albums:${r.id}`)).filter(Boolean)
        .map((a) => ({ ...Catalog.album(a, albInc), subtitle: Catalog.album(a, albInc).year }));
      return {
        ...head, image: Catalog.image(ar, 'profileArt', Catalog.index(info.included), 640) || head.image, tracks, albums,
      };
    });
  }

  async search(query) {
    const q = String(query || '').trim();
    if (!q) return { query: q };
    return this._cached(`search:${q.toLowerCase()}`, async () => {
      const res = await this.tidal.get('/searchResults', {
        'filter[query]': q,
        include: 'topHits,tracks,tracks.artists,tracks.albums,albums,albums.coverArt,artists,artists.profileArt,playlists,playlists.coverArt',
        countryCode: this.country,
      });
      const d = Array.isArray(res.data) ? res.data[0] : res.data;
      const inc = Catalog.index(res.included);
      const map = (ref) => {
        const x = inc.get(`${ref.type}:${ref.id}`);
        if (!x) return null;
        if (x.type === 'tracks') return Catalog.track(x, inc);
        if (x.type === 'albums') return Catalog.album(x, inc);
        if (x.type === 'artists') return Catalog.artist(x, inc);
        if (x.type === 'playlists') return Catalog.playlist(x, inc);
        return null;
      };
      const list = (name, max = 20) => Catalog.rel(d, name).map(map).filter(Boolean).slice(0, max);
      return {
        query: q,
        top: list('topHits', 6),
        tracks: list('tracks'),
        artists: list('artists'),
        albums: list('albums'),
        playlists: list('playlists'),
      };
    });
  }

  // ------------------------------------------------------------------ library changes

  async likeTrack(trackId) {
    await this._setLiked(trackId, true);
  }

  async unlikeTrack(trackId) {
    await this._setLiked(trackId, false);
  }

  async _setLiked(trackId, liked) {
    const id = String(trackId);
    try {
      await this.tidal.request(liked ? 'POST' : 'DELETE', '/userCollectionTracks/me/relationships/items', {
        body: { data: [{ type: 'tracks', id }] },
      });
      this.log(`${liked ? 'Added' : 'Removed'} track ${id} ${liked ? 'to' : 'from'} favorites`);
    } catch (err) {
      this.log(`${liked ? 'Adding' : 'Removing'} favorite track ${id} failed: ${err.message} (HTTP ${err.status})`);
      throw err;
    }
    // TIDAL can take a moment to reflect the change; remember it locally meanwhile.
    this._likeOverrides = this._likeOverrides || new Map();
    this._likeOverrides.set(id, { liked, at: Date.now() });
    this._cache.delete('tracks');
  }

  /** Add a track to one of the user's own playlists. */
  async addToPlaylist(playlistId, trackId) {
    await this.tidal.request('POST', `/playlists/${playlistId}/relationships/items`, {
      body: { data: [{ type: 'tracks', id: String(trackId) }] },
    });
    this._cache.delete(`playlist:${playlistId}`);
    this.log(`Added track ${trackId} to playlist ${playlistId}`);
  }

  /** The top search hit for a free-text query (track, album, artist or playlist), or null. */
  async bestMatch(query) {
    const r = await this.search(query);
    return (r.top && r.top[0]) || (r.tracks && r.tracks[0]) || (r.albums && r.albums[0])
      || (r.artists && r.artists[0]) || (r.playlists && r.playlists[0]) || null;
  }

  /** Track ids in the user's favorites (cached, with recent likes/unlikes applied), for the heart state. */
  async likedIds() {
    const ids = new Set((await this.favoriteTracks()).map((t) => t.id));
    for (const [id, o] of this._likeOverrides || []) {
      if (Date.now() - o.at > 10 * 60 * 1000) { this._likeOverrides.delete(id); continue; }
      if (o.liked) ids.add(id); else ids.delete(id);
    }
    return ids;
  }

}

module.exports = { Catalog, seconds };
