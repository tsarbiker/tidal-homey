'use strict';

const net = require('net');
const { EventEmitter } = require('events');

const PORT = 1255;
const REQUEST_TIMEOUT_MS = 10 * 1000;
const HEARTBEAT_MS = 60 * 1000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 60 * 1000;

function parseMessage(message) {
  const out = {};
  for (const part of String(message || '').split('&')) {
    const i = part.indexOf('=');
    if (i > 0) out[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1));
    else if (part) out[part] = true;
  }
  return out;
}

/** HEOS CLI spec: only '%', '&' and '=' are encoded in values; everything else is sent as-is. */
const heosEncode = (v) => String(v).replace(/%/g, '%25').replace(/&/g, '%26').replace(/=/g, '%3D');

function query(params) {
  return Object.entries(params).map(([k, v]) => `${k}=${heosEncode(v)}`).join('&');
}

/**
 * HEOS CLI connection (JSON lines on TCP 1255) for media playback on the receiver's HEOS player.
 *
 * Events: 'online', 'offline', 'event' (command, params) for change events.
 */
class HeosConnection extends EventEmitter {

  constructor({ host, log }) {
    super();
    this.host = host;
    this.log = log || (() => {});
    this.online = false;
    this.pid = null;
    this.serial = null;
    this._pending = []; // FIFO of { command, resolve, reject, timer }
    this._buffer = '';
    this._closed = false;
    this._reconnectDelay = RECONNECT_MIN_MS;
    this._connect();
  }

  /** Short connection: the HEOS player that has this IP, or null. */
  static async findPlayer(host) {
    const conn = new HeosConnection({ host });
    try {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 5000);
        conn.once('online', () => { clearTimeout(t); resolve(); });
      });
      return { pid: conn.pid, serial: conn.serial, name: conn.name, model: conn.model };
    } catch (err) {
      return null;
    } finally {
      conn.close();
    }
  }

  setHost(host) {
    if (host === this.host) return;
    this.host = host;
    this._socket?.destroy();
  }

  close() {
    this._closed = true;
    clearTimeout(this._reconnectTimer);
    clearInterval(this._heartbeat);
    this._socket?.destroy();
    this.removeAllListeners();
  }

  /** Send "group/command" with params; resolves with { params, payload }. */
  request(command, params = {}) {
    if (!this._socket || this._socket.connecting || this._socket.destroyed) {
      return Promise.reject(new Error('HEOS is offline'));
    }
    return new Promise((resolve, reject) => {
      const entry = { command, resolve, reject };
      entry.timer = setTimeout(() => {
        this._pending = this._pending.filter((p) => p !== entry);
        reject(new Error(`HEOS ${command} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this._pending.push(entry);
      const q = query(params);
      this._socket.write(`heos://${command}${q ? `?${q}` : ''}\r\n`);
    });
  }

  /**
   * Same as request() but adds pid=<this player>. When the connection is down or drops during the
   * command (HEOS sometimes closes it under load), waits for the reconnect and tries once more.
   */
  async player(command, params = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (!this.online) await this.waitOnline();
        return await this.request(command, { pid: this.pid, ...params });
      } catch (err) {
        const dropped = /closed|offline|not found/i.test(err.message);
        if (!dropped || attempt >= 1 || this._closed) throw err;
        this.log(`HEOS ${command} interrupted (${err.message}), retrying after reconnect`);
      }
    }
  }

  /** Resolves when the connection is (back) up, rejects after `timeoutMs`. */
  waitOnline(timeoutMs = 10000) {
    if (this.online) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener('online', onOnline);
        reject(new Error('HEOS is offline'));
      }, timeoutMs);
      const onOnline = () => { clearTimeout(timer); resolve(); };
      this.once('online', onOnline);
    });
  }

  _connect() {
    if (this._closed) return;
    const socket = net.createConnection({ host: this.host, port: PORT });
    this._socket = socket;
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 10000);
    socket.setTimeout(15000);

    socket.on('connect', () => {
      socket.setTimeout(0);
      this._buffer = '';
      this._setup().catch((err) => {
        this.log(`HEOS setup failed: ${err.message}`);
        socket.destroy();
      });
    });
    socket.on('data', (d) => this._onData(d));
    socket.on('timeout', () => socket.destroy(new Error('connect timeout')));
    socket.on('error', (err) => this.log(`HEOS socket error (${this.host}): ${err.message}`));
    socket.on('close', () => {
      if (this._socket !== socket) return;
      clearInterval(this._heartbeat);
      for (const p of this._pending) {
        clearTimeout(p.timer);
        p.reject(new Error('HEOS connection closed'));
      }
      this._pending = [];
      if (this.online) {
        this.online = false;
        this.emit('offline');
      }
      if (this._closed) return;
      this._reconnectTimer = setTimeout(() => this._connect(), this._reconnectDelay);
      this._reconnectDelay = Math.min(this._reconnectDelay * 2, RECONNECT_MAX_MS);
    });
  }

  async _setup() {
    const { payload } = await this.request('player/get_players');
    const me = (payload || []).find((p) => p.ip === this.host);
    if (!me) throw new Error(`no HEOS player with IP ${this.host}`);
    this.pid = me.pid;
    this.serial = me.serial || null;
    this.name = me.name;
    this.model = me.model;
    await this.request('system/register_for_change_events', { enable: 'on' });
    this.online = true;
    this._reconnectDelay = RECONNECT_MIN_MS;
    this.log(`HEOS connected (pid ${this.pid})`);
    this.emit('online');
    clearInterval(this._heartbeat);
    this._heartbeat = setInterval(() => {
      this.request('system/heart_beat').catch(() => this._socket?.destroy());
    }, HEARTBEAT_MS);
  }

  _onData(data) {
    this._buffer += data;
    const lines = this._buffer.split(/\r?\n/);
    this._buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        this.log(`HEOS: bad JSON ${line.slice(0, 120)}`);
        continue;
      }
      this._handle(msg);
    }
  }

  _handle(msg) {
    const { command, result, message } = msg.heos || {};
    if (!command) return;
    const params = parseMessage(message);

    if (command.startsWith('event/')) {
      this.emit('event', command.slice(6), params);
      return;
    }
    if (params['command under process']) return; // final answer follows later

    const idx = this._pending.findIndex((p) => p.command === command);
    if (idx < 0) return;
    const [entry] = this._pending.splice(idx, 1);
    clearTimeout(entry.timer);
    if (result === 'success') {
      entry.resolve({ params, payload: msg.payload, options: msg.options });
    } else {
      entry.reject(new Error(params.text || message || `HEOS ${command} failed`));
    }
  }

}

module.exports = { HeosConnection };
