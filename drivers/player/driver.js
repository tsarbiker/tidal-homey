'use strict';

const Homey = require('homey');

const SELECTED = 'selected';

const match = (q) => (i) => `${i.title} ${i.subtitle || ''}`.toLowerCase().includes(q);
const toResult = (i) => ({
  id: i.id, kind: i.kind, albumId: i.albumId || null, name: i.title, description: i.subtitle || '', image: i.image || undefined,
});

class PlayerDriver extends Homey.Driver {

  async onInit() {
    const catalog = () => {
      if (!this.homey.app.tidal.connected) throw new Error(this.homey.__('player.login_first'));
      return this.homey.app.catalog;
    };
    const action = (id, fn) => this.homey.flow.getActionCard(id).registerRunListener(fn);

    // Autocomplete sources: the library when the query is empty, plus a TIDAL search when typing.
    const sources = {
      play_playlist: async (q) => (await catalog().playlists()).filter(match(q)),
      play_mix: async (q) => (await catalog().mixes()).filter(match(q)),
      play_album: async (q) => this._libraryAndSearch((await catalog().albums()), q, 'albums'),
      play_artist: async (q) => this._libraryAndSearch((await catalog().artists()), q, 'artists'),
      play_track: async (q) => this._libraryAndSearch((await catalog().favoriteTracks()), q, 'tracks'),
    };
    for (const [id, source] of Object.entries(sources)) {
      action(id, ({
        device, item, speaker, mode,
      }) => device.playFromFlow(item, speaker, mode))
        .registerArgumentAutocompleteListener('item', async (query) => (await source(String(query || '').toLowerCase().trim())).slice(0, 50).map(toResult))
        .registerArgumentAutocompleteListener('speaker', async (query) => this.speakerOptions(query, true));
    }

    action('play_search', async ({
      device, query, speaker, mode,
    }) => {
      const hit = await catalog().bestMatch(query);
      if (!hit) throw new Error(this.homey.__('player.nothing_found', { query }));
      return device.playFromFlow(toResult(hit), speaker, mode);
    }).registerArgumentAutocompleteListener('speaker', async (query) => this.speakerOptions(query, true));

    action('like_current', ({ device }) => device.setCurrentLiked(true));
    action('unlike_current', ({ device }) => device.setCurrentLiked(false));
    action('add_current_to_playlist', ({ device, playlist }) => device.addCurrentToPlaylist(playlist.id))
      .registerArgumentAutocompleteListener('playlist', async (query) => {
        const q = String(query || '').toLowerCase();
        return (await catalog().playlists()).filter((p) => p.kind === 'playlist').filter(match(q)).map(toResult);
      });

    this.homey.flow.getConditionCard('current_is_liked')
      .registerRunListener(({ device }) => device.isCurrentLiked());

    action('select_speaker', ({ device, speaker }) => device.selectSpeaker(speaker.id))
      .registerArgumentAutocompleteListener('speaker', async (query) => this.speakerOptions(query, false));
  }

  /** Library items matching the query, followed by TIDAL search results (when the user typed something). */
  async _libraryAndSearch(library, q, type) {
    const own = library.filter(match(q));
    if (!q || q.length < 2) return own;
    const found = ((await this.homey.app.catalog.search(q))[type] || []).filter((i) => !own.some((o) => o.id === i.id));
    return [...own.slice(0, 10), ...found];
  }

  /** HEOS speakers for Flow autocomplete lists; `withSelected` adds "Selected speaker" first. */
  speakerOptions(query, withSelected) {
    const q = String(query || '').toLowerCase();
    const list = this.homey.app.speakers.list()
      .filter((s) => s.name.toLowerCase().includes(q))
      .map((s) => ({ id: s.id, name: s.name, description: s.model }));
    if (withSelected) list.unshift({ id: SELECTED, name: this.homey.__('player.selected_speaker'), description: this.homey.__('player.selected_speaker_hint') });
    return list;
  }

  /**
   * Pairing is a single screen: log in to TIDAL if needed, then add the one player.
   * There is nothing to discover; the player plays on whichever HEOS speaker is selected.
   */
  async onPair(session) {
    const { app } = this.homey;
    const onLogin = () => session.emit('auth', {}).catch(() => {});
    app.on('loginChanged', onLogin);
    session.setHandler('disconnect', async () => app.off('loginChanged', onLogin));
    session.setHandler('status', async () => {
      const exists = this.getDevices().length > 0;
      if (app.tidal.expired) return { connected: false, expired: true, exists };
      if (!app.tidal.connected) return { connected: false, exists };
      return { connected: true, username: app.tidal.auth.username, exists };
    });
    session.setHandler('login', async () => app.startLogin());
  }

}

PlayerDriver.SELECTED = SELECTED;
module.exports = PlayerDriver;
