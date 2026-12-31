import { connect, ConnectionOptions, TLSSocket } from 'tls';
import { promises as fs } from 'fs';
import { pki, md } from 'node-forge';
import { generateKeyPair } from 'crypto';
import { Logger } from 'homebridge';

import { LAP_CA_PEM, LAP_CERT_PEM, LAP_KEY_PEM } from './lapCerts';

const PAIR_PORT = 8083;
const LEAP_PORT = 8081;
// How long the bridge is given to have its button pressed.
const BUTTON_TIMEOUT_MS = 180000;
const REQUEST_TIMEOUT_MS = 10000;
const PING_INTERVAL_MS = 30000;
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000];

export const CREDENTIALS_FILE = 'lutron-homeworks-caseta.json';

export interface Pico {
  name: string;
  serial: string;
}

interface Credentials {
  ca: string;
  cert: string;
  key: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

// Newline separated JSON over TLS, which is how the bridge talks on both its ports.
function openJsonSocket(options: ConnectionOptions, onMessage: (message: any) => void, onClose: () => void): TLSSocket {
  let buffer = '';
  const socket = connect(options);
  socket.setEncoding('utf8');
  socket.on('data', (data: string) => {
    const lines = (buffer + data).split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) {
        let message;
        try {
          message = JSON.parse(line);
        } catch (e) {
          continue;
        }
        onMessage(message);
      }
    }
  });
  // 'close' always follows, and is where the failure is handled.
  socket.on('error', () => undefined);
  socket.on('close', onClose);
  return socket;
}

// Listens to a Caseta bridge for Pico buttons being pressed and released.
export class CasetaBridge {
  private socket?: TLSSocket;
  private readonly pending = new Map<string, (message: any) => void>();
  private readonly subscriptions = new Map<string, { pico: Pico; button: number }>();
  private retries = 0;
  private tag = 0;
  private stopped = false;
  private retryTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  // Called once every Pico has been found and subscribed to.
  onReady?: () => void;
  // Called when the bridge is waiting for its button to be pressed.
  onWaiting?: () => void;

  constructor(
    private readonly log: Logger,
    private readonly host: string,
    private readonly credentialsFile: string,
    private readonly onFound: (pico: Pico) => void,
    private readonly onButton: (pico: Pico, button: number, pressed: boolean) => void,
    private readonly onDisconnect: () => void,
    private readonly ports = { pair: PAIR_PORT, leap: LEAP_PORT },
  ) {}

  async start() {
    let credentials: Credentials;
    try {
      credentials = JSON.parse(await fs.readFile(this.credentialsFile, 'utf8'));
    } catch (e) {
      try {
        credentials = await this.pairAndSave();
        this.log.info('Caseta: paired with the bridge.');
      } catch (error) {
        this.log.warn('Caseta: pairing failed (%s). Trying again.', (error as Error).message);
        this.retry(() => this.start());
        return;
      }
    }
    if (!this.stopped) {
      this.open(credentials);
    }
  }

  async pairAndSave(): Promise<Credentials> {
    const credentials = await this.pair();
    await fs.writeFile(this.credentialsFile, JSON.stringify(credentials), { mode: 0o600 });
    return credentials;
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    this.socket?.destroy();
  }

  private retry(action: () => void) {
    if (!this.stopped) {
      const delay = RETRY_DELAYS_MS[Math.min(this.retries++, RETRY_DELAYS_MS.length - 1)];
      this.retryTimer = setTimeout(action, delay);
    }
  }

  private clearTimers() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
    }
  }

  // Asks the bridge to sign a new certificate, which it only does once its button has been pressed.
  private async pair(): Promise<Credentials> {
    const keys = await new Promise<{ publicKey: string; privateKey: string }>((resolve, reject) => {
      generateKeyPair('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }, (error, publicKey, privateKey) => error ? reject(error) : resolve({ publicKey, privateKey }));
    });
    const csr = pki.createCertificationRequest();
    csr.publicKey = pki.publicKeyFromPem(keys.publicKey);
    csr.setSubject([{ name: 'commonName', value: 'homebridge-lutron-homeworks' }]);
    csr.sign(pki.privateKeyFromPem(keys.privateKey), md.sha256.create());

    return new Promise<Credentials>((resolve, reject) => {
      const socket = openJsonSocket(
        // The bridge is trusted on the strength of its button being pressed.
        { host: this.host, port: this.ports.pair, ca: LAP_CA_PEM, cert: LAP_CERT_PEM, key: LAP_KEY_PEM, rejectUnauthorized: false },
        message => {
          if (message.Body?.Status?.Permissions?.includes('PhysicalAccess')) {
            socket.write(JSON.stringify({
              Header: { RequestType: 'Execute', Url: '/pair', ClientTag: 'get-cert' },
              Body: {
                CommandType: 'CSR',
                Parameters: {
                  CSR: pki.certificationRequestToPem(csr),
                  DisplayName: 'homebridge-lutron-homeworks',
                  DeviceUID: '000000000000',
                  Role: 'Admin',
                },
              },
            }) + '\r\n');
          } else if (message.Header?.ClientTag === 'get-cert') {
            const result = message.Body?.SigningResult;
            if (result) {
              resolve({ ca: result.RootCertificate, cert: result.Certificate, key: keys.privateKey });
            } else {
              reject(new Error('the bridge refused to issue a certificate'));
            }
            socket.destroy();
          }
        },
        () => {
          clearTimeout(timer);
          reject(new Error('the connection closed before the bridge button was pressed'));
        });
      socket.on('error', error => reject(error));
      socket.on('secureConnect', () => {
        this.log.warn('Caseta: to pair, press the small button on the back of the bridge within 3 minutes.');
        this.onWaiting?.();
      });
      const timer = setTimeout(() => socket.destroy(), BUTTON_TIMEOUT_MS);
    });
  }

  private open(credentials: Credentials) {
    let connected = false;
    const socket = openJsonSocket(
      {
        host: this.host,
        port: this.ports.leap,
        ...credentials,
        // The bridge's certificate doesn't name its address, but must be signed by the authority seen at pairing.
        checkServerIdentity: () => undefined,
      },
      message => this.receive(message),
      () => {
        clearTimeout(connectTimer);
        this.clearTimers();
        this.pending.clear();
        this.subscriptions.clear();
        if (connected) {
          this.log.warn('Caseta: lost the connection to the bridge.');
          this.onDisconnect();
        } else if (!this.stopped && this.retries === 0) {
          this.log.warn('Caseta: cannot connect to the bridge at %s; will keep trying. If the bridge was reset or replaced, '
            + 'delete %s to pair again.', this.host, this.credentialsFile);
        }
        this.retry(() => this.open(credentials));
      });
    this.socket = socket;
    const connectTimer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    socket.on('error', error => this.log.debug('Caseta: %s', error.message));
    socket.on('secureConnect', () => {
      clearTimeout(connectTimer);
      connected = true;
      this.subscribe().then(() => {
        this.retries = 0;
      }).catch(error => {
        // A request left over from a connection that has since closed says nothing about the current one.
        if (!socket.destroyed) {
          this.log.warn('Caseta: %s', error.message);
          socket.destroy();
        }
      });
    });
  }

  private receive(message: any) {
    const tag: string = message.Header?.ClientTag;
    const reply = this.pending.get(tag);
    if (reply) {
      this.pending.delete(tag);
      reply(message);
    }
    const subscription = this.subscriptions.get(tag);
    const event = message.Body?.ButtonStatus?.ButtonEvent?.EventType;
    // The reply to subscribing describes the past, so only later reports count.
    if (subscription && !reply && (event === 'Press' || event === 'Release')) {
      this.onButton(subscription.pico, subscription.button, event === 'Press');
    }
  }

  private request(type: string, url: string, tag = 'request-' + ++this.tag): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(tag);
        reject(new Error('the bridge did not answer ' + url));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(tag, message => {
        clearTimeout(timer);
        resolve(message);
      });
      this.socket!.write(JSON.stringify({ CommuniqueType: type, Header: { ClientTag: tag, Url: url } }) + '\r\n');
    });
  }

  private async subscribe() {
    const socket = this.socket;
    const devices = (await this.request('ReadRequest', '/device')).Body?.Devices || [];
    for (const device of devices) {
      if (!String(device.DeviceType).startsWith('Pico')) {
        continue;
      }
      const pico = { name: (device.FullyQualifiedName || [device.Name]).join(' '), serial: String(device.SerialNumber) };
      this.onFound(pico);
      const groups = (await this.request('ReadRequest', device.href + '/buttongroup/expanded')).Body?.ButtonGroupsExpanded || [];
      for (const group of groups) {
        for (const button of group.Buttons || []) {
          const tag = 'button-' + button.href;
          this.subscriptions.set(tag, { pico, button: button.ButtonNumber });
          await this.request('SubscribeRequest', button.href + '/status/event', tag);
        }
      }
    }
    if (socket !== this.socket || socket?.destroyed) {
      return;
    }
    this.log.info('Caseta: listening for Pico buttons.');
    this.onReady?.();
    // Notices a bridge that has gone away without closing the connection.
    this.pingTimer = setInterval(() => {
      this.request('ReadRequest', '/server/1/status/ping').catch(() => socket?.destroy());
    }, PING_INTERVAL_MS);
  }
}
