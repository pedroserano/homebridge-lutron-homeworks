import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import { promises as fs } from 'fs';
import { join } from 'path';

// The plugin itself is compiled to CommonJS.
import casetaSetup from '../dist/casetaSetup.js';
import settings from '../dist/settings.js';

const { discoverBridges, pairBridge, listPicos } = casetaSetup;
const { PLUGIN_NAME } = settings;

// Turns failures into messages the settings screen can show.
async function attempt(action) {
  try {
    return await action();
  } catch (error) {
    throw new RequestError(error.message, { message: error.message });
  }
}

function requireHost(payload) {
  const host = String((payload && payload.host) || '').trim();
  if (!/^[A-Za-z0-9.-]+$/.test(host)) {
    throw new RequestError('Enter the bridge address.', { message: 'Enter the bridge address.' });
  }
  return host;
}

class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/discover', () => attempt(() => discoverBridges()));
    this.onRequest('/pair', payload => {
      const host = requireHost(payload);
      return attempt(() => pairBridge(this.homebridgeStoragePath, host, () => this.pushEvent('waiting', {})));
    });
    this.onRequest('/picos', payload => {
      const host = requireHost(payload);
      return attempt(() => listPicos(this.homebridgeStoragePath, host));
    });
    this.onRequest('/lights', () => this.cachedLights());
    this.ready();
  }

  // Lights the plugin has already added, for those not named in the config.
  async cachedLights() {
    const folder = join(this.homebridgeStoragePath, 'accessories');
    const lights = [];
    for (const file of await fs.readdir(folder).catch(() => [])) {
      if (!file.startsWith('cachedAccessories')) {
        continue;
      }
      try {
        for (const accessory of JSON.parse(await fs.readFile(join(folder, file), 'utf8'))) {
          const context = accessory.context || {};
          if (accessory.plugin === PLUGIN_NAME && context.type !== 'keypad' && context.address) {
            lights.push({ address: context.address, name: context.name || accessory.displayName });
          }
        }
      } catch (error) {
        // A backup or half written file.
      }
    }
    return lights;
  }
}

(() => new UiServer())();
