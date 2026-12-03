'use strict';

const Homey = require('homey');
const { HeosConnection } = require('../../lib/HeosConnection');

const NONE = 'none';
/**
 * Dynamic controls on the device screen (sub-capabilities added and renamed at runtime):
 * - `tidal_item.<n>`: one picker per playlist/mix, so they appear in the picker's top list;
 *   its own short list offers Play now / Play next / Add to queue.
 * - `button.spk_<n>`: one button per HEOS speaker, the selected one marked with a check.
 * Prefix → maximum count; other prefixes are leftovers of earlier versions and get removed.
 */
const DYNAMIC = { it: 40, spk: 8 };
const LEFTOVER_BUTTONS = ['pl', 'mx', 'q'];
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
    this._buttonTitles = new Map();

    this.library = this.homey.app.library;
    this._buttonActions = {}; // capability id → async () => {}
    this._buttonListeners = new Set();
    this._buttonQueue = Promise.resolve();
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
    this.registerCapabilityListener('speaker_position', () => {
      throw new Error(this.homey.__('player.no_seek'));
    });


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
    const wanted = this.driver.manifest.capabilities;
    for (const cap of this.getCapabilities()) {
      if (cap.startsWith('button.') || cap.startsWith('tidal_item.')) continue; // managed at runtime
      if (!wanted.includes(cap)) await this.removeCapability(cap).catch(this.error);
    }
    for (const cap of wanted) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
    }
  }

  // ---------------------------------------------------------------- named buttons

  /**
   * Make the device show one button per entry: `entries` = [{ title, action }]. Buttons are
   * sub-capabilities `button.<prefix>_<n>`, added, renamed or removed as the list changes.
   * Changes run one at a time so overlapping updates cannot add the same button twice.
   */
  _syncButtons(prefix, entries) {
    return this._syncDynamic('button', prefix, entries);
  }

  _syncDynamic(base, prefix, entries) {
    this._buttonQueue = this._buttonQueue.then(async () => {
      const list = entries.slice(0, DYNAMIC[prefix] || 50);
      const wanted = list.map((e, i) => `${base}.${prefix}_${i + 1}`);
      for (const cap of this.getCapabilities()) {
        if (cap.startsWith(`${base}.${prefix}_`) && !wanted.includes(cap)) {
          await this.removeCapability(cap).catch(this.error);
          delete this._buttonActions[cap];
          this._buttonTitles.delete(cap);
        }
      }
      for (let i = 0; i < list.length; i++) {
        const cap = wanted[i];
        if (!this.hasCapability(cap)) await this.addCapability(cap).catch(this.error);
        if (this._buttonTitles.get(cap) !== list[i].title) {
          await this.setCapabilityOptions(cap, { title: { en: list[i].title } }).catch(this.error);
          this._buttonTitles.set(cap, list[i].title);
        }
        this._buttonActions[cap] = list[i].action;
        if (!this._buttonListeners.has(cap)) {
          this._buttonListeners.add(cap);
          this.registerCapabilityListener(cap, async (value) => {
            const action = this._buttonActions[cap];
            if (action) await action(value, cap);
          });
        }
      }
    }).catch(this.error);
    return this._buttonQueue;
  }

  /** One picker per playlist and mix (they fill the picker's top list); leftovers are removed. */
  _updateLibraryPickers() {
    for (const prefix of LEFTOVER_BUTTONS) this._syncButtons(prefix, []);
    const items = [
      ...this.library.playlists.map((i) => ({ ...i, label: `♫ ${i.name}` })),
      ...this.library.mixes.map((i) => ({ ...i, label: `◎ ${i.name}` })),
    ];
    this._syncDynamic('tidal_item', 'it', items.map((i) => ({
      title: i.label,
      action: async (mode, cap) => {
        if (!mode || mode === NONE) return;
        try {
          await this.playItem(i.kind, i.id, mode);
        } finally {
          this.homey.setTimeout(() => this.setCapabilityValue(cap, NONE).catch(this.error), 1500);
        }
      },
    })));
  }

  /** One button per HEOS speaker; the selected one carries a check mark. */
  _updateSpeakerButtons() {
    const sel = this.selectedId;
    this._syncButtons('spk', this._choices().map((sp) => ({
      title: `${sp.id === sel ? '✓ ' : '🔈 '}${sp.name}`,
      action: () => this.selectSpeaker(sp.id),
    })));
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

  // ---------------------------------------------------------------- warnings

  _setSpeakerWarning(text) {
    this._speakerWarning = text;
    this.updateWarning();
  }

  /** Show the most important problem: an expired TIDAL login first, then the speaker connection. */
  updateWarning() {
    const tidal = this.homey.app.tidal;
    const text = tidal && tidal.expired ? this.homey.__('player.login_expired') : this._speakerWarning;
    if (text === this._shownWarning) return;
    this._shownWarning = text;
    (text ? this.setWarning(text) : this.unsetWarning()).catch(this.error);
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
    this._updateSpeakerButtons();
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
      this._setSpeakerWarning(this.homey.__('player.no_speaker_hint'));
      return;
    }
    if (speaker && speaker.ip !== this.getStoreValue('speakerIp')) this.setStoreValue('speakerIp', speaker.ip).catch(this.error);
    this._setSpeakerWarning(this.homey.__('player.connecting'));
    const heos = new HeosConnection({ host, log: (...a) => this.log(...a) });
    this.heos = heos;
    heos.on('online', () => {
      this._setSpeakerWarning(null);
      this._refresh().catch((err) => this.log('Refresh failed:', err.message));
    });
    heos.on('offline', () => this._setSpeakerWarning(this.homey.__('player.offline')));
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
    let queue;
    try {
      queue = await this.getQueue();
    } catch (err) {
      return;
    }
    this.homey.api.realtime('queue', { id: this.getData().id, ...queue });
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
    if (url && url !== this._artUrl && !PRIVATE_URL.test(url)) this._setAlbumArt(url).catch(this.error);
  }

  /**
   * Show new album art. The Homey app caches an image by its id, so changing the URL of one image
   * can leave the old picture on screen when the device view is opened again. Every new cover
   * therefore gets its own image, and the previous one is unregistered.
   */
  async _setAlbumArt(url) {
    this._artUrl = url;
    const previous = this._art;
    try {
      const art = await this.homey.images.createImage();
      art.setUrl(url.replace(/^http:/, 'https:'));
      if (this._artUrl !== url) { // a newer cover arrived meanwhile
        await art.unregister().catch(() => {});
        return;
      }
      await this.setAlbumArtImage(art);
      this._art = art;
      if (previous) await previous.unregister().catch(() => {});
    } catch (err) {
      if (this._artUrl === url) this._artUrl = null; // try again on the next update
      this.log('Album art update failed:', err.message);
    }
  }

  /** What the selected speaker plays now (TIDAL tracks carry sid 10 and the TIDAL track id as mid). */
  get nowPlaying() {
    return this._media;
  }

  async onUninit() {
    this._art?.unregister().catch(() => {});
    this.library.removeListener('change', this._onLibraryChange);
    this.speakers.removeListener('change', this._onSpeakerChange);
    this.heos?.close();
  }

  async onDeleted() {
    this._art?.unregister().catch(() => {});
    this.library.removeListener('change', this._onLibraryChange);
    this.speakers.removeListener('change', this._onSpeakerChange);
    this.heos?.close();
  }

}

module.exports = PlayerDevice;
