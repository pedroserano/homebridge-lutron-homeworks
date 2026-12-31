// What the settings screen needs: finding the bridge, pairing with it and listing its Picos.
import { promises as fs } from 'fs';
import { join } from 'path';
import { Bonjour } from 'bonjour-service';
import { Logger } from 'homebridge';

import { CasetaBridge, CREDENTIALS_FILE, Pico } from './caseta';

const DISCOVERY_MS = 4000;
const LIST_TIMEOUT_MS = 20000;

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as unknown as Logger;

export interface Found {
  name: string;
  host: string;
}

// Lutron bridges announce themselves on the local network.
export function discoverBridges(): Promise<Found[]> {
  return new Promise(resolve => {
    const found = new Map<string, Found>();
    const bonjour = new Bonjour();
    const browser = bonjour.find({ type: 'lutron' }, service => {
      const host = (service.addresses || []).find(address => /^\d+\.\d+\.\d+\.\d+$/.test(address));
      if (host) {
        found.set(host, { name: service.name, host });
      }
    });
    setTimeout(() => {
      browser.stop();
      bonjour.destroy();
      resolve([...found.values()]);
    }, DISCOVERY_MS);
  });
}

function bridge(storagePath: string, host: string, onFound: (pico: Pico) => void, ports?: { pair: number; leap: number }) {
  return new CasetaBridge(quiet, host, join(storagePath, CREDENTIALS_FILE), onFound,
    () => undefined, () => undefined, ports);
}

export async function pairBridge(storagePath: string, host: string, onWaiting: () => void,
  ports?: { pair: number; leap: number }): Promise<void> {
  const client = bridge(storagePath, host, () => undefined, ports);
  client.onWaiting = onWaiting;
  await client.pairAndSave();
}

export async function listPicos(storagePath: string, host: string,
  ports?: { pair: number; leap: number }): Promise<Pico[]> {
  // Without this, connecting would start pairing.
  await fs.access(join(storagePath, CREDENTIALS_FILE)).catch(() => {
    throw new Error('Not paired with the bridge yet.');
  });
  const picos: Pico[] = [];
  const client = bridge(storagePath, host, pico => picos.push(pico), ports);
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Could not connect to the bridge at ' + host + '.')), LIST_TIMEOUT_MS);
      client.onReady = () => resolve();
      client.start();
    });
  } finally {
    clearTimeout(timer!);
    client.stop();
  }
  return picos;
}
