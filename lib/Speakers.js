'use strict';

const { EventEmitter } = require('events');

/**
 * Live list of HEOS players on the network, from the app's mDNS discovery (_heos-audio._tcp).
 * Emits 'change' when a speaker appears or its name/address changes.
 */
class Speakers extends EventEmitter {

  constructor(homey) {
    super();
    this._map = new Map();
    this._strategy = homey.discovery.getStrategy('heos');
    for (const r of Object.values(this._strategy.getDiscoveryResults())) this._add(r, false);
    this._strategy.on('result', (r) => this._add(r, true));
  }

  _add(result, emit) {
    if (!result || !result.address) return;
    const txt = result.txt || {};
    const speaker = {
      id: String(result.id),
      ip: result.address,
      name: result.name || txt.model || result.address,
      model: txt.model || '',
    };
    const prev = this._map.get(speaker.id);
    this._map.set(speaker.id, speaker);
    if (emit && (!prev || prev.ip !== speaker.ip || prev.name !== speaker.name)) this.emit('change', speaker);
  }

  list() {
    return [...this._map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id) {
    return this._map.get(String(id)) || null;
  }

}

module.exports = { Speakers };
