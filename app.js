'use strict';

const Homey = require('homey');
const { TidalApi } = require('./lib/TidalApi');
const { Speakers } = require('./lib/Speakers');
const { Library } = require('./lib/Library');
const { Catalog } = require('./lib/Catalog');
const { Releases } = require('./lib/Releases');

const AUTH_KEY = 'tidal_auth';

class TidalApp extends Homey.App {

  async onInit() {
    this.speakers = new Speakers(this.homey);
    this.tidal = new TidalApi({
      clientId: Homey.env.TIDAL_CLIENT_ID,
      store: {
        get: () => this.homey.settings.get(AUTH_KEY) || null,
        set: (auth) => this.homey.settings.set(AUTH_KEY, auth),
      },
      log: (...a) => this.log(...a),
      onExpired: () => this._onLoginChanged(),
    });
    // Any change to the stored login (log in, log out, expiry) updates the device warnings.
    this.homey.settings.on('set', (key) => { if (key === AUTH_KEY) this._onLoginChanged(); });
    this.homey.settings.on('unset', (key) => { if (key === AUTH_KEY) this._onLoginChanged(); });
    this.catalog = new Catalog({ tidal: this.tidal, log: (...a) => this.log(...a) });
    this.library = new Library({
      tidal: this.tidal, catalog: this.catalog, homey: this.homey, log: (...a) => this.log(...a),
    });
    this.homey.dashboards.getWidget('browser')
      .registerSettingAutocompleteListener('device', async (query) => {
        const q = String(query || '').toLowerCase();
        return this.homey.drivers.getDriver('player').getDevices()
          .map((d) => ({ name: d.getName(), id: d.getData().id }))
          .filter((d) => d.name.toLowerCase().includes(q));
      });
    this.library.refresh().catch(() => {});
    this.releases = new Releases({
      homey: this.homey,
      catalog: this.catalog,
      tidal: this.tidal,
      log: (...a) => this.log(...a),
      onRelease: (release) => this._announceRelease(release),
    });
    this.log(`Player for TIDAL started (${this.tidal.connected ? `logged in as ${this.tidal.auth.username}` : 'not logged in'})`);
  }

  /** Tell the devices, settings page and widget that the TIDAL login changed (or expired). */
  _onLoginChanged() {
    let devices = [];
    try { devices = this.homey.drivers.getDriver('player').getDevices(); } catch (err) { /* drivers not ready yet */ }
    for (const device of devices) device.updateWarning();
    if (this.tidal.expired) this.homey.api.realtime('auth', { connected: false, expired: true });
    this.emit('loginChanged');
  }

  /** Fire "A favorite artist released something new" on every TIDAL player device. */
  async _announceRelease(release) {
    this.log(`New release: ${release.artist} – ${release.title} (${release.type})`);
    let cover = null;
    if (release.image) {
      cover = await this.homey.images.createImage();
      cover.setUrl(release.image);
    }
    const card = this.homey.flow.getDeviceTriggerCard('new_release');
    for (const device of this.homey.drivers.getDriver('player').getDevices()) {
      await card.trigger(device, {
        artist: release.artist, title: release.title, type: release.type, cover,
      }).catch(this.error);
    }
  }

  /** Status for the settings page. */
  async getStatus() {
    if (this.tidal.expired) return { connected: false, expired: true };
    if (!this.tidal.connected) return { connected: false };
    const { username, country } = this.tidal.auth;
    let playlists = null;
    try {
      const { data } = await this.tidal.getAll('/userCollectionPlaylists/me/relationships/items', {}, 1000);
      playlists = data.length;
    } catch (err) {
      if (this.tidal.expired) return { connected: false, expired: true };
      return { connected: true, username, country, error: err.message };
    }
    return {
      connected: true, username, country, playlists,
    };
  }

  /** Start the TIDAL login; resolves with the URL the settings page opens in a popup. */
  async startLogin() {
    const { url, verifier } = this.tidal.createLogin();
    const callback = await this.homey.cloud.createOAuth2Callback(url);
    return new Promise((resolve, reject) => {
      const timer = this.homey.setTimeout(() => reject(new Error('Could not start the TIDAL login. Try again.')), 30000);
      this._loginCallback = callback; // keep the login session alive while the user logs in elsewhere
      callback
        .on('url', (popupUrl) => {
          this.homey.clearTimeout(timer);
          resolve(popupUrl);
        })
        .on('code', async (code) => {
          try {
            if (code instanceof Error) throw code;
            const auth = await this.tidal.finishLogin(code, verifier);
            this.log(`Logged in to TIDAL as ${auth.username} (${auth.country})`);
            this.homey.api.realtime('auth', { connected: true, username: auth.username });
            this._onLoginChanged();
            this.catalog.clearCache();
            this.library.refresh().catch(() => {});
          } catch (err) {
            this.error('TIDAL login failed:', err.message);
            this.homey.api.realtime('auth', { connected: false, error: err.message });
          }
        });
    });
  }

  async logout() {
    this.tidal.logout();
    this._onLoginChanged();
    this.library.refresh().catch(() => {});
    this.homey.api.realtime('auth', { connected: false });
  }

}

module.exports = TidalApp;
