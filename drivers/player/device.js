'use strict';

const Homey = require('homey');
const { HeosConnection } = require('../../lib/HeosConnection');

const NONE = 'none';
const PICKERS = { tidal_playlist: 'playlist', tidal_mix: 'mix', tidal_album: 'album' };
const REPEAT_TO_HOMEY = { off: 'none', on_one: 'track', on_all: 'playlist' };
const REPEAT_TO_HEOS = { none: 'off', track: 'on_one', playlist: 'on_all' };
const VOLUME_STEP = 3; // HEOS volume is 0..100
const PRIVATE_URL = /^https?:\/\/(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * The TIDAL player: one device that controls and shows whichever HEOS speaker is selected
 * in its "Speaker" picker.
 */
class PlayerDevice extends Homey.Device {

  async onInit() {
    this.speakers = this.homey.app.speakers;
    this._media = {};
    this._libKeys = {};

    this.registerCapabilityListener('output_speaker', (id) => this.selectSpeaker(id));
    this.library = this.homey.app.library;
    for (const [cap, kindDefault] of Object.entries(PICKERS)) {
      this.registerCapabilityListener(cap, (id) => this._pick(cap, kindDefault, id));
    }
    this._onLibraryChange = () => this._updateLibraryPickers();
    this.library.on('change', this._onLibraryChange);
    this.registerCapabilityListener('speaker_playing', (play) => this.player('player/set_play_state', { state: play ? 'play' : 'pause' }));
    this.registerCapabilityListener('speaker_next', () => this.player('player/play_next'));
    this.registerCapabilityListener('speaker_prev', () => this.player('player/play_previous'));
    this.registerCapabilityListener('speaker_shuffle', (on) => this.player('player/set_play_mode', { shuffle: on ? 'on' : 'off' }));
    this.registerCapabilityListener('speaker_repeat', (mode) => this.player('player/set_play_mode', { repeat: REPEAT_TO_HEOS[mode] || 'off' }));
    this.registerCapabilityListener('volume_set', (v) => this.player('player/set_volume', { level: Math.round(v * 100) }));
    this.registerCapabilityListener('volume_up', () => this.player('player/volume_up', { step: VOLUME_STEP }));
    this.registerCapabilityListener('volume_down', () => this.player('player/volume_down', { step: VOLUME_STEP }));
    this.registerCapabilityListener('volume_mute', (m) => this.player('player/set_mute', { state: m ? 'on' : 'off' }));
    this.registerCapabilityListener('tidal_queue', (v) => this._pickQueue(v));
    this.registerCapabilityListener('speaker_position', () => {
      throw new Error(this.homey.__('player.no_seek'));
    });

    try {
      this._art = await this.homey.images.createImage();
      await this.setAlbumArtImage(this._art);
    } catch (err) {
      this.error('Album art setup failed:', err);
    }

    this._onSpeakerChange = (speaker) => {
      this._updatePicker();
      if (speaker.id === this.selectedId && speaker.ip !== this._host) this._connect();
    };
    this.speakers.on('change', this._onSpeakerChange);

    // First run: pick the only speaker if there is exactly one.
    if (!this.selectedId) {
      const list = this.speakers.list();
      if (list.length === 1) await this._remember(list[0]);
    }
    await this._migrate();
    this._updatePicker();
    this._updateLibraryPickers();
    this._connect();
  }

  /** Add capabilities that devices paired with an earlier version lack. */
  async _migrate() {
    for (const cap of this.driver.manifest.capabilities) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
  }

  /** Fill the playlist / mix / album pickers from the TIDAL library. */
  _updateLibraryPickers() {
    const lists = {
      tidal_playlist: this.library.playlists,
      tidal_mix: this.library.mixes,
      tidal_album: this.library.albums,
    };
    for (const [cap, items] of Object.entries(lists)) {
      if (!this.hasCapability(cap)) continue;
      const values = [
        { id: NONE, title: { en: this.homey.__(`player.choose_${cap}`) } },
        ...items.map((i) => ({ id: `${i.kind}:${i.id}`, title: { en: i.name } })),
      ];
      const key = JSON.stringify(values);
      if (key === this._libKeys[cap]) continue;
      this._libKeys[cap] = key;
      this.setCapabilityOptions(cap, { values }).catch((err) => this.log(`Could not fill ${cap}:`, err.message));
      if (this.getCapabilityValue(cap) !== NONE) this.setCapabilityValue(cap, NONE).catch(this.error);
    }
  }

  /** A playlist, mix or album was chosen in a picker: play it now, then reset the picker. */
  async _pick(cap, kindDefault, value) {
    if (!value || value === NONE) return;
    const [kind, ...rest] = String(value).split(':');
    const id = rest.join(':');
    try {
      await this.playItem(kind || kindDefault, id);
    } finally {
      this.homey.setTimeout(() => this.setCapabilityValue(cap, NONE).catch(this.error), 1500);
    }
  }

  /** Play a TIDAL playlist, mix or album on the selected speaker. */
  async playItem(kind, id, mode = 'replace', { index = 0, albumId = null } = {}) {
    if (!this.heos) throw new Error(this.homey.__('player.offline'));
    await this.heos.waitOnline().catch(() => { throw new Error(this.homey.__('player.offline')); });
    this.log(`Playing ${kind} ${id} (${mode}${index ? `, from track ${index + 1}` : ''})`);
    await this.library.play(this.heos, kind, id, { mode, index, albumId });
  }

  // ---------------------------------------------------------------- Flow cards

  /** Play a Flow autocomplete item ({ kind, id, albumId }) on the chosen speaker (or the selected one). */
  async playFromFlow(item, speaker, mode = 'replace') {
    if (!item || !item.id) throw new Error(this.homey.__('player.choose_item'));
    if (speaker && speaker.id && speaker.id !== 'selected' && speaker.id !== this.selectedId) {
      await this.selectSpeaker(speaker.id);
      await this._waitOnline();
    }
    await this.playItem(item.kind, item.id, mode || 'replace', { albumId: item.albumId || null });
  }

  async _waitOnline(timeoutMs = 8000) {
    const start = Date.now();
    while (!(this.heos && this.heos.online)) {
      if (Date.now() - start > timeoutMs) throw new Error(this.homey.__('player.offline'));
      await new Promise((r) => this.homey.setTimeout(r, 200));
    }
  }

  /** TIDAL track id of the song playing now, or an error when it is not a TIDAL song. */
  currentTrackId() {
    const m = this._media || {};
    if (String(m.sid) !== '10' || !m.mid) throw new Error(this.homey.__('player.not_tidal'));
    return String(m.mid);
  }

  async setCurrentLiked(liked) {
    const id = this.currentTrackId();
    if (liked) await this.homey.app.catalog.likeTrack(id);
    else await this.homey.app.catalog.unlikeTrack(id);
    this._pushWidget();
  }

  async isCurrentLiked() {
    const id = this.currentTrackId();
    return (await this.homey.app.catalog.likedIds()).has(id);
  }

  async addCurrentToPlaylist(playlistId) {
    await this.homey.app.catalog.addToPlaylist(playlistId, this.currentTrackId());
  }

  get selectedId() {
    return this.getStoreValue('speakerId') || null;
  }

  /** Speaker choices for the picker: discovered speakers, plus the selected one if it is offline now. */
  _choices() {
    const list = this.speakers.list().map((s) => ({ id: s.id, name: s.name }));
    const sel = this.selectedId;
    if (sel && !list.some((s) => s.id === sel)) {
      list.push({ id: sel, name: `${this.getStoreValue('speakerName') || sel} (offline)` });
    }
    return list;
  }

  _updatePicker() {
    const values = [
      { id: NONE, title: { en: this.homey.__('player.no_speaker') } },
      ...this._choices().map((s) => ({ id: s.id, title: { en: s.name } })),
    ];
    const key = JSON.stringify(values);
    if (key !== this._pickerKey) {
      this._pickerKey = key;
      this.setCapabilityOptions('output_speaker', { values })
        .catch((err) => this.log('Could not update the speaker picker:', err.message));
    }
    const value = this.selectedId || NONE;
    if (this.getCapabilityValue('output_speaker') !== value) this.setCapabilityValue('output_speaker', value).catch(this.error);
  }

  async _remember(speaker) {
    await this.setStoreValue('speakerId', speaker ? speaker.id : null);
    await this.setStoreValue('speakerName', speaker ? speaker.name : null);
    await this.setStoreValue('speakerIp', speaker ? speaker.ip : null);
  }

  /** Point the player at another speaker (by HEOS discovery id), or at none. */
  async selectSpeaker(id) {
    if (!id || id === NONE) {
      await this._remember(null);
    } else {
      const speaker = this.speakers.get(id);
      if (!speaker) throw new Error(this.homey.__('player.speaker_not_found'));
      await this._remember(speaker);
      this.log(`Speaker selected: ${speaker.name} (${speaker.ip})`);
    }
    this._updatePicker();
    this._connect();
  }

  _connect() {
    this.heos?.close();
    this.heos = null;
    const speaker = this.selectedId && this.speakers.get(this.selectedId);
    const host = speaker ? speaker.ip : this.getStoreValue('speakerIp');
    this._host = host;
    this._clearMedia();
    if (!this.selectedId || !host) {
      this.setWarning(this.homey.__('player.no_speaker_hint')).catch(this.error);
      return;
    }
    if (speaker && speaker.ip !== this.getStoreValue('speakerIp')) this.setStoreValue('speakerIp', speaker.ip).catch(this.error);
    this.setWarning(this.homey.__('player.connecting')).catch(this.error);
    const heos = new HeosConnection({ host, log: (...a) => this.log(...a) });
    this.heos = heos;
    heos.on('online', () => {
      this.unsetWarning().catch(this.error);
      this._refresh().catch((err) => this.log('Refresh failed:', err.message));
    });
    heos.on('offline', () => this.setWarning(this.homey.__('player.offline')).catch(this.error));
    heos.on('event', (name, params) => this._onEvent(name, params));
  }

  async player(command, params) {
    if (!this.heos) throw new Error(this.homey.__('player.offline'));
    return this.heos.player(command, params); // waits for a reconnect and retries once
  }

  _set(cap, value) {
    if (!this.hasCapability(cap) || this.getCapabilityValue(cap) === value) return;
    this.setCapabilityValue(cap, value).then(() => this._pushWidget()).catch(this.error);
  }

  _clearMedia() {
    this._media = {};
    this._position = null;
    for (const cap of ['speaker_track', 'speaker_artist', 'speaker_album']) this._set(cap, '');
    this._set('speaker_playing', false);
  }

  _onEvent(name, params) {
    if (!this.heos || (params.pid !== undefined && String(params.pid) !== String(this.heos.pid))) return;
    if (name === 'player_state_changed') this._set('speaker_playing', params.state === 'play');
    else if (name === 'player_now_playing_changed') this._refreshNowPlaying().catch(this.error);
    else if (name === 'player_volume_changed') {
      this._set('volume_set', Number(params.level) / 100);
      this._set('volume_mute', params.mute === 'on');
    } else if (name === 'repeat_mode_changed') this._set('speaker_repeat', REPEAT_TO_HOMEY[params.repeat] || 'none');
    else if (name === 'shuffle_mode_changed') this._set('speaker_shuffle', params.shuffle === 'on');
    else if (name === 'player_now_playing_progress') this._onProgress(params);
    else if (name === 'player_queue_changed') this._refreshQueue().catch(() => {});
  }

  /** HEOS reports the position every second; Homey only needs it every few seconds. */
  _onProgress({ cur_pos: pos, duration }) {
    const dur = Math.round(Number(duration) / 1000) || null;
    const cur = Math.round(Number(pos) / 1000);
    this._position = { cur, dur, at: Date.now() };
    if (dur !== this.getCapabilityValue('speaker_duration')) this._set('speaker_duration', dur);
    const last = this.getCapabilityValue('speaker_position');
    if (typeof last !== 'number' || Math.abs(cur - last) >= 5 || cur < last) this._set('speaker_position', cur);
  }

  // ---------------------------------------------------------------- queue

  /** The HEOS queue from the current song onwards (up to 100 songs). */
  async getQueue() {
    if (!this.heos || !this.heos.online) return { current: null, items: [] };
    const current = Number(this._media && this._media.qid) || 1;
    const from = Math.max(0, current - 1);
    const { payload = [] } = await this.heos.player('player/get_queue', { range: `${from},${from + 99}` });
    return {
      current,
      items: payload.map((q) => ({
        qid: Number(q.qid), title: q.song, subtitle: q.artist, album: q.album, image: q.image_url ? q.image_url.replace(/^http:/, 'https:') : null,
      })),
    };
  }

  async _refreshQueue() {
    if (!this.hasCapability('tidal_queue')) return;
    let queue;
    try {
      queue = await this.getQueue();
    } catch (err) {
      return;
    }
    const values = [
      { id: NONE, title: { en: this.homey.__('player.queue_empty') } },
      ...queue.items.slice(0, 50).map((q) => ({
        id: `q:${q.qid}`,
        title: { en: `${q.qid === queue.current ? '▶ ' : ''}${q.title}${q.subtitle ? ` · ${q.subtitle}` : ''}` },
      })),
    ];
    const key = JSON.stringify(values);
    if (key !== this._libKeys.tidal_queue) {
      this._libKeys.tidal_queue = key;
      await this.setCapabilityOptions('tidal_queue', { values }).catch((err) => this.log('Could not fill the queue picker:', err.message));
      if (this.getCapabilityValue('tidal_queue') !== NONE) this.setCapabilityValue('tidal_queue', NONE).catch(this.error);
    }
    this.homey.api.realtime('queue', { id: this.getData().id, ...queue });
  }

  async _pickQueue(value) {
    if (!value || value === NONE) return;
    try {
      await this.jumpTo(Number(String(value).replace('q:', '')));
    } finally {
      this.homey.setTimeout(() => this.setCapabilityValue('tidal_queue', NONE).catch(this.error), 1500);
    }
  }

  async jumpTo(qid) {
    await this.player('player/play_queue', { qid });
  }

  // ---------------------------------------------------------------- widget

  /** Everything the TIDAL widget's player bar shows. */
  getWidgetState() {
    const cap = (id) => this.getCapabilityValue(id);
    const m = this._media || {};
    const pos = this._position;
    let position = pos ? pos.cur : null;
    if (pos && cap('speaker_playing')) position = Math.min(pos.dur || Infinity, pos.cur + Math.round((Date.now() - pos.at) / 1000));
    return {
      id: this.getData().id,
      speaker: this.selectedId ? { id: this.selectedId, name: this.getStoreValue('speakerName') } : null,
      speakers: this.speakers.list().map((s) => ({ id: s.id, name: s.name, model: s.model })),
      online: Boolean(this.heos && this.heos.online),
      playing: cap('speaker_playing') === true,
      title: cap('speaker_track') || '',
      artist: cap('speaker_artist') || '',
      album: cap('speaker_album') || '',
      image: m.image_url && !PRIVATE_URL.test(m.image_url) ? m.image_url.replace(/^http:/, 'https:') : null,
      trackId: String(m.sid) === '10' && m.mid ? String(m.mid) : null,
      albumId: String(m.sid) === '10' && m.album_id ? String(m.album_id) : null,
      qid: Number(m.qid) || null,
      volume: cap('volume_set'),
      muted: cap('volume_mute') === true,
      shuffle: cap('speaker_shuffle') === true,
      repeat: cap('speaker_repeat') || 'none',
      position,
      duration: pos ? pos.dur : cap('speaker_duration'),
    };
  }

  _pushWidget() {
    this.homey.clearTimeout(this._widgetTimer);
    this._widgetTimer = this.homey.setTimeout(() => this.homey.api.realtime('player', this.getWidgetState()), 150);
  }

  /** Player commands from the widget go through the normal capability listeners. */
  async widgetCommand(action, value) {
    const run = (capId, v) => this.triggerCapabilityListener(capId, v);
    switch (action) {
      case 'play': return run('speaker_playing', true);
      case 'pause': return run('speaker_playing', false);
      case 'next': return run('speaker_next', true);
      case 'prev': return run('speaker_prev', true);
      case 'shuffle': return run('speaker_shuffle', Boolean(value));
      case 'repeat': return run('speaker_repeat', String(value));
      case 'volume': return run('volume_set', Math.max(0, Math.min(1, Number(value))));
      case 'mute': return run('volume_mute', Boolean(value));
      case 'speaker': return this.selectSpeaker(String(value));
      case 'jump': return this.jumpTo(Number(value));
      default: throw new Error(`Unknown action ${action}`);
    }
  }

  async _refresh() {
    const state = await this.heos.player('player/get_play_state');
    this._set('speaker_playing', state.params.state === 'play');
    const vol = await this.heos.player('player/get_volume');
    this._set('volume_set', Number(vol.params.level) / 100);
    const mute = await this.heos.player('player/get_mute');
    this._set('volume_mute', mute.params.state === 'on');
    const mode = await this.heos.player('player/get_play_mode');
    this._set('speaker_repeat', REPEAT_TO_HOMEY[mode.params.repeat] || 'none');
    this._set('speaker_shuffle', mode.params.shuffle === 'on');
    await this._refreshNowPlaying();
  }

  async _refreshNowPlaying() {
    const { payload = {} } = await this.heos.player('player/get_now_playing_media');
    this._media = payload;
    this._set('speaker_track', payload.song || payload.station || '');
    this._set('speaker_artist', payload.artist || '');
    this._set('speaker_album', payload.album || '');
    if (String(payload.sid) === '10' && payload.mid && String(payload.mid) !== this._lastTidalMid) {
      this._lastTidalMid = String(payload.mid);
      this.homey.flow.getDeviceTriggerCard('tidal_song_started')
        .trigger(this, { track: payload.song || '', artist: payload.artist || '', album: payload.album || '' })
        .catch(this.error);
    }
    if (Number(payload.qid) !== this._lastQid) {
      this._lastQid = Number(payload.qid);
      this._refreshQueue().catch(() => {});
    }
    this._pushWidget();
    const url = payload.image_url || null;
    if (url !== this._artUrl && this._art && url && !PRIVATE_URL.test(url)) {
      this._artUrl = url;
      this._art.setUrl(url.replace(/^http:/, 'https:'));
      this._art.update().catch((err) => this.log('Album art update failed:', err.message));
    }
  }

  /** What the selected speaker plays now (TIDAL tracks carry sid 10 and the TIDAL track id as mid). */
  get nowPlaying() {
    return this._media;
  }

  async onUninit() {
    this.library.removeListener('change', this._onLibraryChange);
    this.speakers.removeListener('change', this._onSpeakerChange);
    this.heos?.close();
  }

  async onDeleted() {
    this.library.removeListener('change', this._onLibraryChange);
    this.speakers.removeListener('change', this._onSpeakerChange);
    this.heos?.close();
  }

}

module.exports = PlayerDevice;
