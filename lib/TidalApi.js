'use strict';

const crypto = require('crypto');
const https = require('https');
const { URL, URLSearchParams } = require('url');

const AUTHORIZE_URL = 'https://login.tidal.com/authorize';
const TOKEN_URL = 'https://auth.tidal.com/v1/oauth2/token';
const API_URL = 'https://openapi.tidal.com/v2';
const REDIRECT_URI = 'https://callback.athom.com/oauth2/callback';
const SCOPES = [
  'user.read', 'collection.read', 'collection.write', 'playlists.read', 'playlists.write',
  'recommendations.read', 'search.read',
];
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const MIN_GAP_MS = 350; // space API calls out: third-party apps have strict rate limits
const MAX_RETRIES = 3;

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function httpRequest(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    // Always send a length: some servers drop chunked bodies on DELETE.
    const allHeaders = body ? { ...headers, 'Content-Length': Buffer.byteLength(body) } : headers;
    const req = https.request(url, { method, headers: allHeaders, timeout: 15000 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch (err) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('TIDAL request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

class TidalError extends Error {

  constructor(message, status) {
    super(message);
    this.status = status;
  }

}

/**
 * TIDAL login (OAuth 2 authorization code with PKCE) and API calls with automatic token refresh.
 * `store` persists the tokens: { get(): auth|null, set(auth|null) }.
 */
class TidalApi {

  constructor({
    clientId, store, log, onExpired,
  }) {
    this.clientId = clientId;
    this.onExpired = onExpired || (() => {});
    this.store = store;
    this.log = log || (() => {});
    this._refreshing = null;
    this._queue = Promise.resolve();
    this._lastCall = 0;
  }

  /** Run API calls one at a time with a small gap between them. */
  _schedule(fn) {
    const run = this._queue.then(async () => {
      const wait = this._lastCall + MIN_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await fn();
      } finally {
        this._lastCall = Date.now();
      }
    });
    this._queue = run.catch(() => {});
    return run;
  }

  get auth() {
    return this.store.get();
  }

  get connected() {
    return Boolean(this.auth && this.auth.refreshToken && !this.auth.expired);
  }

  /** True when TIDAL rejected the stored login (revoked, password changed, ...): the user must log in again. */
  get expired() {
    return Boolean(this.auth && this.auth.expired);
  }

  /** Start a login: returns the URL to open and the PKCE verifier needed to finish it. */
  createLogin() {
    const verifier = base64url(crypto.randomBytes(48));
    const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: REDIRECT_URI,
      scope: SCOPES.join(' '),
      code_challenge_method: 'S256',
      code_challenge: challenge,
    }).toString();
    return { url: url.toString(), verifier };
  }

  /** Finish a login with the code TIDAL sent back; stores the tokens and the user's profile. */
  async finishLogin(code, verifier) {
    const token = await this._token({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    });
    this._saveToken(token);
    const me = await this.get('/users/me');
    const attrs = (me.data && me.data.attributes) || {};
    this.store.set({
      ...this.auth,
      userId: me.data && me.data.id,
      username: attrs.username || attrs.email || '',
      country: attrs.country || 'US',
    });
    return this.auth;
  }

  logout() {
    this.store.set(null);
  }

  async _token(params) {
    const form = { client_id: this.clientId, ...params };
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    // Public client with PKCE: no client secret is needed (or shipped).
    const res = await httpRequest('POST', TOKEN_URL, { headers, body: new URLSearchParams(form).toString() });
    if (res.status !== 200 || !res.json || !res.json.access_token) {
      const msg = (res.json && (res.json.error_description || res.json.error)) || `HTTP ${res.status}`;
      throw new TidalError(`TIDAL login failed: ${msg}`, res.status);
    }
    return res.json;
  }

  _saveToken(token) {
    const prev = this.auth || {};
    this.store.set({
      ...prev,
      accessToken: token.access_token,
      refreshToken: token.refresh_token || prev.refreshToken,
      expiresAt: Date.now() + (Number(token.expires_in) || 3600) * 1000,
      expired: false,
    });
  }

  async _accessToken() {
    const auth = this.auth;
    if (!auth || !auth.refreshToken) throw new TidalError('Not logged in to TIDAL', 401);
    if (auth.accessToken && auth.expiresAt - REFRESH_MARGIN_MS > Date.now()) return auth.accessToken;
    if (auth.expired) throw new TidalError('TIDAL login expired', 401);
    if (!this._refreshing) {
      this._refreshing = this._token({ grant_type: 'refresh_token', refresh_token: auth.refreshToken })
        .then((token) => this._saveToken(token))
        .catch((err) => {
          // 400/401 from the token endpoint means TIDAL no longer accepts this login.
          if (err.status === 400 || err.status === 401) {
            this.log('TIDAL rejected the stored login; the user has to log in again');
            this.store.set({ ...this.auth, accessToken: null, expired: true });
            this.onExpired();
            throw new TidalError('TIDAL login expired', 401);
          }
          throw err; // network trouble etc.: keep the login and try again later
        })
        .finally(() => { this._refreshing = null; });
    }
    await this._refreshing;
    return this.auth.accessToken;
  }

  /** GET an API path (relative to /v2) with query params; adds countryCode when the endpoint wants it. */
  async get(path, query = {}) {
    return this.request('GET', path, { query });
  }

  async request(method, path, opts = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._schedule(() => this._request(method, path, opts));
      } catch (err) {
        if (err.status !== 429 || attempt >= MAX_RETRIES) throw err;
        const delay = (err.retryAfter || 2 ** attempt * 2) * 1000;
        this.log(`TIDAL rate limit, retrying in ${Math.round(delay / 1000)} s`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  async _request(method, path, { query = {}, body } = {}) {
    const url = new URL(API_URL + path);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const send = async () => httpRequest(method, url.toString(), {
      headers: {
        Authorization: `Bearer ${await this._accessToken()}`,
        Accept: 'application/vnd.api+json',
        ...(body ? { 'Content-Type': 'application/vnd.api+json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let res = await send();
    if (res.status === 401 && !this.expired) {
      // Token revoked or expired early: force one refresh and retry.
      this.store.set({ ...this.auth, expiresAt: 0 });
      res = await send();
    }
    if (res.status === 429) {
      const err = new TidalError('TIDAL is busy (rate limit). Try again in a minute.', 429);
      err.retryAfter = Number(res.headers['retry-after']) || null;
      throw err;
    }
    if (res.status >= 400) {
      const err = res.json && res.json.errors && res.json.errors[0];
      throw new TidalError(`TIDAL: ${(err && (err.detail || err.title)) || `HTTP ${res.status}`}`, res.status);
    }
    return res.json || {};
  }

  /** Follow JSON:API cursor pages (up to `max` items) and return { data, included }. */
  async getAll(path, query = {}, max = 500) {
    const data = [];
    const included = [];
    let cursor;
    do {
      const page = await this.get(path, { ...query, 'page[cursor]': cursor });
      data.push(...(page.data || []));
      included.push(...(page.included || []));
      cursor = page.links && page.links.meta && page.links.meta.nextCursor;
    } while (cursor && data.length < max);
    return { data, included };
  }

}

module.exports = {
  TidalApi, TidalError, REDIRECT_URI, SCOPES,
};
