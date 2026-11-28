'use strict';

const Homey = require('homey');

class PlayerDriver extends Homey.Driver {

  async onInit() {
    this.homey.flow.getActionCard('select_speaker')
      .registerRunListener(({ device, speaker }) => device.selectSpeaker(speaker.id))
      .registerArgumentAutocompleteListener('speaker', async (query) => this.speakerOptions(query));
  }

  /** HEOS speakers for Flow autocomplete lists. */
  speakerOptions(query) {
    const q = String(query || '').toLowerCase();
    return this.homey.app.speakers.list()
      .filter((s) => s.name.toLowerCase().includes(q))
      .map((s) => ({ id: s.id, name: s.name, description: s.model }));
  }

  /** One TIDAL player per Homey; it plays on whichever speaker is selected. */
  async onPairListDevices() {
    return [{ name: 'TIDAL', data: { id: 'tidal-player' } }];
  }

}

module.exports = PlayerDriver;
