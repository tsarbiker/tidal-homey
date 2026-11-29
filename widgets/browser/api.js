'use strict';

function device(homey, id) {
  const d = homey.drivers.getDriver('player').getDevices().find((x) => x.getData().id === id)
    || homey.drivers.getDriver('player').getDevices()[0];
  if (!d) throw new Error('Add the TIDAL device first, then choose it in the widget settings.');
  return d;
}

function catalog(homey) {
  if (homey.app.tidal.expired) throw new Error('Your TIDAL login has expired. Log in again in the app settings.');
  if (!homey.app.tidal.connected) throw new Error('Log in to TIDAL in the app settings first.');
  return homey.app.catalog;
}

async function playerState(homey, d) {
  const state = d.getWidgetState();
  if (state.trackId && homey.app.tidal.connected) {
    try {
      state.liked = (await homey.app.catalog.likedIds()).has(state.trackId);
    } catch (err) {
      state.liked = null;
    }
  }
  return state;
}

module.exports = {
  async getPlayer({ homey, query }) {
    return playerState(homey, device(homey, query.device));
  },

  async getHome({ homey }) {
    return catalog(homey).home();
  },

  async getCollection({ homey, query }) {
    const c = catalog(homey);
    switch (query.type) {
      case 'playlists': return c.playlists();
      case 'albums': return c.albums();
      case 'artists': return c.artists();
      case 'mixes': return c.mixes();
      case 'tracks': return c.favoriteTracks();
      default: throw new Error(`Unknown collection ${query.type}`);
    }
  },

  async getDetail({ homey, query }) {
    const c = catalog(homey);
    if (query.kind === 'album') return c.albumDetail(query.id);
    if (query.kind === 'artist') return c.artistDetail(query.id);
    return c.playlistDetail(query.id);
  },

  async search({ homey, query }) {
    return catalog(homey).search(query.q);
  },

  async getQueue({ homey, query }) {
    return device(homey, query.device).getQueue();
  },

  async play({ homey, body }) {
    const d = device(homey, body.device);
    await d.playItem(body.kind, body.id, body.mode || 'replace', { index: Number(body.index) || 0, albumId: body.albumId || null });
    if (body.shuffle !== undefined) await d.widgetCommand('shuffle', Boolean(body.shuffle)).catch(() => {});
    return playerState(homey, d);
  },

  async control({ homey, body }) {
    const d = device(homey, body.device);
    await d.widgetCommand(body.action, body.value);
    return playerState(homey, d);
  },

  async like({ homey, body }) {
    const c = catalog(homey);
    if (body.like) await c.likeTrack(body.trackId);
    else await c.unlikeTrack(body.trackId);
    return { liked: Boolean(body.like) };
  },
};
