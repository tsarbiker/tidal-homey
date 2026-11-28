'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.getStatus();
  },
  async login({ homey }) {
    return { url: await homey.app.startLogin() };
  },
  async logout({ homey }) {
    await homey.app.logout();
    return { connected: false };
  },
};
