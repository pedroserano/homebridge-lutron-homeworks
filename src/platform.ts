import { API, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { LutronHomeworksPlatformAccessory } from './platformAccessory';
import { ConnectionHandler, ConnectionConfig } from './connectionHandler';
import { join } from 'path';
import { CasetaBridge, CREDENTIALS_FILE, Pico } from './caseta';
import { LutronKeypadAccessory, normalizeKeypadAddress } from './keypad';

// Which HomeKit controls a keypad button gets.
export type ButtonShow = 'both' | 'button' | 'switch';

interface KeypadConfig {
  name?: string;
  show?: ButtonShow;
  toggle?: boolean;
  buttons: { number: number; name?: string; show?: ButtonShow; lights?: string[]; toggle?: boolean }[];
}

// Light commands arriving this soon after a press are taken to be that button's HomeKit automation.
const LEARN_LIGHTS_MS = 3000;

// Button numbers on a Pico remote.
const PICO_ON = 0;
const PICO_OFF = 2;
const PICO_RAISE = 3;
const PICO_LOWER = 4;

interface PicoConfig {
  name: string;
  serial?: string;
  lights?: string[];
  keypad?: string;
  onOff?: boolean;
}

// Turns "1.4.1.1.1", "[01:04:01:01:01]" etc. into the form the processor reports.
function normalizeLightAddress(address: string): string {
  return (String(address).match(/\d+/g) || []).map(part => part.padStart(2, '0')).join(':');
}

export class LutronHomeworksPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service = this.api.hap.Service;
  public readonly Characteristic: typeof Characteristic = this.api.hap.Characteristic;

  public readonly accessories: PlatformAccessory[] = [];

  private connection: ConnectionHandler;
  private deviceHandlers = {};
  private devices = {};
  private ignoreDevices: string[] = [];
  private defaultFadeTime = 1;
  private fullDiscovery = false;
  private discoveryStarted = false;
  private keypads = new Map<string, KeypadConfig>();
  private keypadHandlers = new Map<string, LutronKeypadAccessory>();
  private learnKeypads = false;
  private scanKeypads = false;
  private scanFound = new Set<string>();
  private scanTimer?: NodeJS.Timeout;
  private levels = new Map<string, number>();
  private sentLeds = new Map<string, boolean>();
  private caseta?: CasetaBridge;
  private readonly picoRamps = new Map<string, string[]>();
  private learning?: { address: string; button: number; lights: Set<string>; heard: boolean; timer: NodeJS.Timeout };

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.log.debug('Finished initializing platform:', this.config.name);

    if ('devices' in this.config) {
      if (Array.isArray(this.config.devices)) {
        for (let i = 0; i < this.config.devices.length; i++) {
          if (typeof this.config.devices === 'object') {
            const x = this.config.devices[i];
            if ('address' in x) {
              this.devices[x.address] = {};
              if (x['type'] === 'fan') {
                this.devices[x.address]['type'] = 'fan';
              }
              if ('name' in x) {
                this.devices[x.address]['name'] = x['name'];
                this.log.debug('Found name ' + x['name'] + ' in customDevice ' + x.address);
              }
              if ('fadeTime' in x) {
                this.devices[x.address]['fadeTime'] = x['fadeTime'];
                this.log.debug('Found fadeTime ' + x['fadeTime'] + ' in customDevice ' + x.address);
              }
            } else {
              this.log.warn('customDevice at index ' + i + ' does not contain an address. Values: ' + this.config.devices[i]);
            }
          } else {
            this.log.warn('customDevice at index ' + i + ' is not an object. Values: ' + this.config.devices[i]);
          }
        }
      } else {
        log.warn('Error processing devices from config. Make sure devices is of type Array.');
      }
    }

    if ('ignoreDevices' in this.config) {
      if (Array.isArray(this.config.ignoreDevices)) {
        this.ignoreDevices = this.config.ignoreDevices;
      } else {
        log.warn('Error processing ignoreDevices from config. Make sure ignoreDevices is of type Array.');
      }
    } else {
      this.ignoreDevices = [];
    }

    if ('defaultFadeTime' in this.config) {
      if (typeof this.config.defaultFadeTime === 'number') {
        this.defaultFadeTime = this.config.defaultFadeTime;
      } else {
        log.warn('Error processing defaultFadeTime from config. Make sure defaultFadeTime is of type number.');
      }
    }

    if ('fullDiscovery' in this.config) {
      if (typeof this.config.fullDiscovery === 'boolean') {
        this.fullDiscovery = this.config.fullDiscovery;
      } else {
        log.warn('Error processing fullDiscovery from config. Make sure fullDiscovery is of type boolean.');
      }
    }

    this.learnKeypads = this.config.learnKeypads === true;
    this.scanKeypads = this.config.scanKeypads === true;
    for (const keypad of Array.isArray(this.config.keypads) ? this.config.keypads : []) {
      const address = normalizeKeypadAddress(String(keypad?.address));
      if (!address) {
        log.warn('Ignoring keypad with invalid address (expected processor:link:keypad): %s', keypad?.address);
        continue;
      }
      const buttons = (Array.isArray(keypad.buttons) ? keypad.buttons : [])
        .filter(b => Number.isInteger(b?.number) && b.number >= 1 && b.number <= 24)
        .map(b => ({ ...b, lights: (Array.isArray(b.lights) ? b.lights : []).map(normalizeLightAddress).filter(Boolean) }));
      this.keypads.set(address, { name: keypad.name, show: keypad.show, toggle: keypad.toggle, buttons });
    }

    const connectionConfig: ConnectionConfig = {
      // Explicit setting wins. If it's missing, infer TCP when a host is given and no serial path is set.
      connectionType: this.config.connectionType === 'tcp' ? 'tcp'
        : this.config.connectionType === 'serial' ? 'serial'
          : (this.config.host !== undefined && this.config.serialPath === undefined ? 'tcp' : 'serial'),
      serialPath: this.config.serialPath !== undefined ? String(this.config.serialPath) : undefined,
      baudRate: this.config.baudRate !== undefined ? Number(this.config.baudRate) : 115200,
      host: this.config.host !== undefined ? String(this.config.host) : undefined,
      port: this.config.port !== undefined ? Number(this.config.port) : 23,
      loginRequired: this.config.loginRequired !== undefined ? Boolean(this.config.loginRequired) : false,
      username: this.config.username !== undefined ? String(this.config.username) : 'lutron',
      password: this.config.password !== undefined ? String(this.config.password) : 'integration',
    };

    // Validate before connecting so a bad config gives a clear message instead of crashing the bridge.
    if (connectionConfig.connectionType === 'tcp' && !connectionConfig.host) {
      this.log.error('connectionType is "tcp" but no "host" is set in config.json. Set "host" to your Homeworks processor IP address.');
    } else if (connectionConfig.connectionType === 'serial' && !connectionConfig.serialPath) {
      this.log.error(
        'No "serialPath" is set, so serial mode cannot start. '
        + 'For ethernet, set "connectionType": "tcp" and "host": "<processor IP>". '
        + 'For RS-232, set "serialPath" (e.g. /dev/ttyUSB0).',
      );
    }

    this.connection = new ConnectionHandler(connectionConfig, this.log);

    // Only connect; don't send any write/discovery commands here!
    const configValid = connectionConfig.connectionType === 'tcp' ? !!connectionConfig.host : !!connectionConfig.serialPath;
    (configValid ? this.connection.connect() : Promise.reject(new Error('Invalid connection settings; see error above.'))).then(() => {
      this.log.info('Connected to Lutron Homeworks');
      
      // Add a small timeout (e.g., 100ms) before sending the first command
      setTimeout(() => {
        this.log.info('Delay complete, starting device discovery immediately.');
        this.startDiscovery();
      }, 100); // 100 milliseconds is usually sufficient

    }).catch((err) => {
      // Log and stay alive; throwing here would crash the whole child bridge.
      this.log.error('Failed to connect:', err instanceof Error ? err.message : err);
    });

    // Handle incoming data lines from processor
    this.connection.on('data', (line: string) => {
      this.handleResponse(line);
    });

    this.connection.on('close', () => {
      this.log.warn('Connection closed, attempting to reconnect...');
    });

    this.connection.on('reconnected', () => {
      this.log.info('Reconnected to Lutron Homeworks');
      // Same short delay as at startup. If the processor wasn't reachable then, discovery is still due.
      setTimeout(() => this.discoveryStarted ? this.refreshDevices() : this.startDiscovery(), 100);
    });

    // Without a listener, an emitted 'error' (a rejected login) would crash the bridge.
    this.connection.on('error', (err: Error) => {
      this.log.error('Connection error:', err.message);
    });

    // Remove any .write() or .discoverDevices() calls from didFinishLaunching
    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      // NO device discovery or writes here!
      this.restoreCachedAccessories();
      this.addConfiguredKeypads();
      this.startCaseta();
    });
    this.api.on('shutdown', () => this.caseta?.stop());
  }

  // Attach handlers to every cached accessory so it stays usable in HomeKit even if discovery never hears from it.
  restoreCachedAccessories() {
    for (const accessory of [...this.accessories]) {
      if (accessory.context.type === 'keypad') {
        this.restoreKeypad(accessory);
        continue;
      }
      const device = accessory.context.address;
      if (typeof device !== 'string') {
        this.log.warn('Cached accessory %s has no address. Skipping.', accessory.displayName);
        continue;
      }
      if (device in this.deviceHandlers) {
        this.log.debug('Cached accessory %s already handled by discovery.', device);
        continue;
      }

      if (this.ignoreDevices.includes(device)) {
        this.log.info('Found cached device %s but is marked as an ignored device. Removing from system.', accessory.context.name);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.accessories.splice(this.accessories.indexOf(accessory), 1);
        continue;
      }

      this.log.debug('Restoring cached accessory %s before discovery.', device);
      this.setContext(accessory, device);
      accessory.displayName = accessory.context.name;
      this.deviceHandlers[device] = new LutronHomeworksPlatformAccessory(this, accessory);
    }
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.debug('Loading accessory from cache:', accessory.context.name);
    this.accessories.push(accessory);
  }

  discoverDevices() {
    this.log.info('Starting device discovery');
    this.discoveryStarted = true;
    this.connection.write('\r');
    this.connection.write('DLMON\r');
    this.discoverKeypads();
    this.queryLedLights(new Set([...Object.keys(this.devices), ...this.accessories.map(a => String(a.context.address))]));

    const known = new Set<string>(Object.keys(this.devices));
    for (const accessory of this.accessories) {
      if (accessory.context.type !== 'keypad' && typeof accessory.context.address === 'string') {
        known.add(accessory.context.address);
      }
    }

    // The full scan sends thousands of commands and keeps the processor busy long after startup,
    // so once devices are known only ask about those.
    if (known.size > 0 && !this.fullDiscovery) {
      this.log.info('Refreshing %d known devices (set fullDiscovery to scan for new ones)', known.size);
      for (const address of known) {
        this.connection.write('RDL, [' + address + ']\r');
      }
      return;
    }

    let a, b, c, d, e;
    for (a = 1; a <= 16; a++) {
      for (b = 4; b <= 6; b++) {
        for (c = 1; c <= 4; c++) {
          for (d = 1; d <= 12; d++) {
            for (e = 1; e <= 4; e++) {
              const address = '['
                + a.toString().padStart(2, '0') + ':'
                + b.toString().padStart(2, '0') + ':'
                + c.toString().padStart(2, '0') + ':'
                + d.toString().padStart(2, '0') + ':'
                + e.toString().padStart(2, '0') + ']';
              this.connection.write('RDL, ' + address + '\r');
            }
          }
        }
      }
    }
    // The scan above only covers some 5-part addresses, so also ask for every device named in the config.
    for (const configured of Object.keys(this.devices)) {
      this.connection.write('RDL, [' + configured + ']\r');
    }
    this.log.info('Finished device discovery');
  }

  // The processor forgets monitoring settings with the session, and states may have changed meanwhile.
  refreshDevices() {
    // The processor may have restarted and lost the LEDs we set, so send them all again.
    this.sentLeds.clear();
    this.levels.clear();
    this.connection.write('\r');
    this.connection.write('DLMON\r');
    // No keypad scan here: it is a startup diagnostic.
    this.discoverKeypads(false);
    for (const address of Object.keys(this.deviceHandlers)) {
      this.connection.write('RDL, [' + address + ']\r');
    }
    this.queryLedLights(new Set(Object.keys(this.deviceHandlers)));
  }

  // Asks for the level of any light that drives an LED and isn't already being asked about.
  private queryLedLights(asked: Set<string>) {
    for (const keypad of this.keypads.values()) {
      for (const light of keypad.buttons.reduce<string[]>((all, b) => all.concat(b.lights || []), [])) {
        if (!asked.has(light)) {
          asked.add(light);
          this.connection.write('RDL, [' + light + ']');
        }
      }
    }
  }

  // A "lights" list in the config wins; otherwise what was learned from the button's automation.
  private lightsFor(address: string, button: number): string[] {
    const configured = this.keypads.get(address)?.buttons.find(b => b.number === button)?.lights;
    return configured?.length ? configured : this.keypadHandlers.get(address)?.learnedLights(button) || [];
  }

  // Called when a press is passed to HomeKit, to see which lights its automation then turns on.
  learnLights(address: string, button: number) {
    this.finishLearning();
    this.learning = { address, button, lights: new Set(), heard: false, timer: setTimeout(() => this.finishLearning(), LEARN_LIGHTS_MS) };
  }

  private finishLearning() {
    const learning = this.learning;
    if (!learning) {
      return;
    }
    clearTimeout(learning.timer);
    this.learning = undefined;
    // No commands at all says nothing: there may be no automation, or the home hub may be away.
    if (!learning.heard) {
      return;
    }
    const { address, button } = learning;
    const lights = [...learning.lights].sort();
    this.log.info('Keypad [%s] button %d controls %d light(s): %s', address, button, lights.length, lights.join(', '));
    this.keypadHandlers.get(address)?.setLearnedLights(button, lights);
    const accessory = this.accessories.find(a => a.context.type === 'keypad' && a.context.address === address);
    if (accessory) {
      this.api.updatePlatformAccessories([accessory]);
    }
    if (lights.length) {
      this.syncLed(address, button, true);
    } else if (this.sentLeds.get(address + '/' + button)) {
      this.sentLeds.set(address + '/' + button, false);
      this.connection.write('SETLED, [' + address + '], ' + button + ', 0');
    }
  }

  // The lights a press should turn off: a button's lit lights, unless "toggle" is false.
  litToggleLights(address: string, button: number): string[] {
    const keypad = this.keypads.get(address);
    const config = keypad?.buttons.find(b => b.number === button);
    // Either one turns it off: the settings screen saves "true" on every button, which mustn't undo the keypad's setting.
    if (config?.toggle === false || keypad?.toggle === false) {
      return [];
    }
    return this.lightsFor(address, button).filter(light => (this.levels.get(light) || 0) > 0);
  }

  turnOff(lights: string[]) {
    for (const light of lights) {
      this.fade(light, 0, this.devices[light]?.['fadeTime'] ?? this.defaultFadeTime);
    }
  }

  // Starts raising or lowering a button's lights, and returns which ones.
  startRamp(address: string, button: number, up: boolean): string[] {
    return this.rampLights(this.lightsFor(this.closeLearning(address, button), button), up);
  }

  // An arrow can follow the button before the learning window has closed.
  private closeLearning(address: string, button: number): string {
    if (this.learning?.address === address && this.learning.button === button) {
      this.finishLearning();
    }
    return address;
  }

  private rampLights(all: string[], up: boolean): string[] {
    const lights = all.filter(light => !this.isFan(light));
    this.sendToDimmers(up ? 'RAISEDIM' : 'LOWERDIM', lights);
    return lights;
  }

  stopRamp(lights: string[]) {
    this.sendToDimmers('STOPDIM', lights);
    // Ask where they ended up.
    for (const light of lights) {
      this.connection.write('RDL, [' + light + ']\r');
    }
  }

  private sendToDimmers(command: string, lights: string[]) {
    // The processor takes at most 10 addresses in one command.
    for (let i = 0; i < lights.length; i += 10) {
      this.connection.write(command + ', ' + lights.slice(i, i + 10).map(light => '[' + light + ']').join(', ') + '\r');
    }
  }

  private startCaseta() {
    const host = (this.config.caseta as { host?: string } | undefined)?.host;
    if (!host) {
      return;
    }
    const credentials = join(this.api.user.storagePath(), CREDENTIALS_FILE);
    this.caseta = new CasetaBridge(this.log, String(host), credentials,
      pico => this.log.info('Caseta: found Pico "%s" (serial %s)%s', pico.name, pico.serial,
        this.picoConfig(pico) ? '' : ', which is not listed in "picos"'),
      (pico, button, pressed) => this.handlePico(pico, button, pressed),
      () => this.releasePicos());
    this.caseta.start();
  }

  // Matched on the name shown in the Lutron app, with or without its area, or on the serial number.
  private picoConfig(pico: Pico): PicoConfig | undefined {
    const simplify = (text: unknown) => String(text).trim().toLowerCase();
    const picos = Array.isArray(this.config.picos) ? this.config.picos as PicoConfig[] : [];
    // The serial number, saved by the settings screen, still matches after a rename in the Lutron app.
    return picos.find(config => config?.serial === pico.serial) || picos.find(config => {
      if (config?.serial) {
        return false;
      }
      const wanted = simplify(config?.name);
      return wanted === simplify(pico.name) || wanted === pico.serial || simplify(pico.name).endsWith(' ' + wanted);
    });
  }

  private handlePico(pico: Pico, button: number, pressed: boolean) {
    this.log.info('Caseta: Pico "%s" button %d %s', pico.name, button, pressed ? 'pressed' : 'released');
    const config = this.picoConfig(pico);
    if (!config) {
      return;
    }
    const key = pico.serial + '/' + button;
    if (!pressed) {
      this.stopRamp(this.picoRamps.get(key) || []);
      this.picoRamps.delete(key);
      return;
    }
    const lights = this.picoLights(config);
    if (button === PICO_RAISE || button === PICO_LOWER) {
      this.picoRamps.set(key, this.rampLights(lights, button === PICO_RAISE));
    } else if ((button === PICO_ON || button === PICO_OFF) && config.onOff !== false) {
      for (const light of lights) {
        const fadeTime = this.isFan(light) ? 0 : this.devices[light]?.['fadeTime'] ?? this.defaultFadeTime;
        this.fade(light, button === PICO_ON ? 100 : 0, fadeTime);
      }
    }
  }

  // The listed lights, or else those of the last button pressed on the named keypad.
  private picoLights(config: PicoConfig): string[] {
    if (config.lights?.length) {
      return config.lights;
    }
    const address = config.keypad ? normalizeKeypadAddress(String(config.keypad)) : null;
    const button = address ? this.keypadHandlers.get(address)?.lastPressed() : undefined;
    return address && button !== undefined ? this.lightsFor(this.closeLearning(address, button), button) : [];
  }

  // A release can't arrive once the bridge is gone, so stop whatever was ramping.
  private releasePicos() {
    for (const lights of this.picoRamps.values()) {
      this.stopRamp(lights);
    }
    this.picoRamps.clear();
  }

  // Lights the button's LED while any of its lights is on. The processor ignores this for LEDs
  // that HomeWorks programming already drives.
  private syncLed(address: string, button: number, force = false) {
    const lights = this.lightsFor(address, button);
    // Say nothing until the processor has reported at least one of the lights.
    if (this.ignoreDevices.includes(address) || !lights.some(light => this.levels.has(light))) {
      return;
    }
    const on = lights.some(light => (this.levels.get(light) || 0) > 0);
    const key = address + '/' + button;
    if (force || this.sentLeds.get(key) !== on) {
      this.sentLeds.set(key, on);
      this.connection.write('SETLED, [' + address + '], ' + button + ', ' + (on ? 1 : 0));
    }
  }

  private updateLevel(light: string, brightness: number) {
    this.levels.set(light, brightness);
    for (const [address, handler] of this.keypadHandlers) {
      for (const button of handler.buttonNumbers()) {
        if (this.lightsFor(address, button).includes(light)) {
          this.syncLed(address, button);
        }
      }
    }
  }

  discoverKeypads(scan = this.scanKeypads) {
    const known = new Set<string>(this.keypads.keys());
    for (const accessory of this.accessories) {
      if (accessory.context.type === 'keypad') {
        known.add(accessory.context.address);
      }
    }
    if (known.size === 0 && !this.learnKeypads && !scan) {
      return;
    }

    if (this.learnKeypads) {
      this.log.info('Learning keypads: press a keypad button to add it');
    }
    this.connection.write('KBMON');
    this.connection.write('KLMON');

    if (scan) {
      this.log.info('Scanning for keypads');
      for (let processor = 1; processor <= 16; processor++) {
        for (let link = 4; link <= 6; link++) {
          for (let keypad = 1; keypad <= 32; keypad++) {
            const address = normalizeKeypadAddress(processor + ':' + link + ':' + keypad);
            this.connection.write('RKLS, [' + address + ']');
          }
        }
      }
    }
    for (const address of known) {
      this.connection.write('RKLS, [' + address + ']');
    }
  }

  private getKeypadName(address: string): string {
    return this.keypads.get(address)?.name || 'Keypad ' + address;
  }

  // A button's "show" setting wins over its keypad's. Anything unrecognised means both.
  getShow(address: string, button: number): ButtonShow {
    const keypad = this.keypads.get(address);
    const show = keypad?.buttons.find(b => b.number === button)?.show || keypad?.show;
    return show === 'button' || show === 'switch' ? show : 'both';
  }

  private restoreKeypad(accessory: PlatformAccessory) {
    const address: string = accessory.context.address;
    if (this.keypadHandlers.has(address)) {
      return;
    }
    if (this.ignoreDevices.includes(address)) {
      this.log.info('Keypad %s is marked as an ignored device. Removing from system.', address);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.splice(this.accessories.indexOf(accessory), 1);
      return;
    }
    this.keypadHandlers.set(address, new LutronKeypadAccessory(this, accessory));
    // Saves any services added since the accessory was cached.
    this.api.updatePlatformAccessories([accessory]);
  }

  private addConfiguredKeypads() {
    for (const [address, keypad] of this.keypads) {
      for (const button of keypad.buttons) {
        this.addButton(address, button.number, button.name);
      }
    }
  }

  // Creates the keypad accessory on its first button. A name from config replaces the stored one.
  private addButton(address: string, button: number, name?: string) {
    if (this.ignoreDevices.includes(address)) {
      return;
    }
    let handler = this.keypadHandlers.get(address);
    let accessory = this.accessories.find(a => a.context.type === 'keypad' && a.context.address === address);
    const isNew = !accessory;
    if (!accessory) {
      this.log.info('Adding new keypad accessory:', address);
      accessory = new this.api.platformAccessory(this.getKeypadName(address), this.api.hap.uuid.generate('keypad:' + address));
      accessory.context = { type: 'keypad', address, buttons: {} };
    }
    if (!handler) {
      handler = new LutronKeypadAccessory(this, accessory);
      this.keypadHandlers.set(address, handler);
    }

    handler.setButton(button, name || accessory.context.buttons[button] || this.getKeypadName(address) + ' Button ' + button);

    if (isNew) {
      this.accessories.push(accessory);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    } else {
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  // Returns true if the line was a keypad report.
  private processKeypadLine(line: string): boolean {
    const match = line.match(/\b(KBP|KBR|KBH|KBDT|KLS), *\[([\d:]+)\], *(\d+)/);
    if (!match) {
      return false;
    }
    const address = normalizeKeypadAddress(match[2]);
    if (!address) {
      return true;
    }

    if (match[1] === 'KLS') {
      if (this.scanKeypads) {
        this.reportScan(address);
      }
      this.keypadHandlers.get(address)?.updateLeds(match[3]);
      return true;
    }

    const report = match[1];
    const button = Number(match[3]);
    this.log.info('Keypad [%s] button %d %s', address, button,
      { KBP: 'pressed', KBR: 'released', KBH: 'held', KBDT: 'double tapped' }[report]);
    if (report === 'KBP' && this.learnKeypads && button >= 1 && button <= 22 && !this.keypadHandlers.get(address)?.hasButton(button)) {
      this.addButton(address, button);
      // Ask for the LEDs so the new switch starts in the right state.
      this.connection.write('RKLS, [' + address + ']');
    }
    this.keypadHandlers.get(address)?.handleButton(report, button);
    // A tap can leave the keypad's LED out of step, so send it again after each release.
    if (report === 'KBR') {
      this.syncLed(address, button, true);
    }
    return true;
  }

  // Logs each keypad that answers, then a summary once the replies stop.
  private reportScan(address: string) {
    if (!this.scanFound.has(address)) {
      this.scanFound.add(address);
      this.log.info('Scan: keypad address [%s] answered', address);
    }
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
    }
    this.scanTimer = setTimeout(() => {
      this.log.info('Scan: %d keypad addresses answered: %s', this.scanFound.size, [...this.scanFound].sort().join(', '));
    }, 10000);
  }

  pressButton(address: string, button: number) {
    // KBP alone is a press with no release, so send both.
    this.connection.write('KBP, [' + address + '], ' + button);
    this.connection.write('KBR, [' + address + '], ' + button);
  }

  isFan(device: string): boolean {
    return this.devices[device]?.['type'] === 'fan';
  }

  addDevice(device: string, brightness: number) {
    this.log.debug('Starting initialization for device', device);

    const uuid = this.api.hap.uuid.generate(device);
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

    if (existingAccessory) {
      if (this.ignoreDevices.includes(device)) {
        this.log.info('Found existing device %s but is marked as an ignored device. Removing from system.', existingAccessory.context.name);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory]);
      } else {
        this.log.debug('Existing device %s not found in ignoreDevices. Adding to system.', existingAccessory.context.name);
        this.log.debug('Restoring existing accessory from cache: %s', existingAccessory.context.name);

        this.setContext(existingAccessory, device);
        existingAccessory.displayName = existingAccessory.context.name;

        const accessoryHandler = new LutronHomeworksPlatformAccessory(this, existingAccessory);
        accessoryHandler.updateState(brightness);

        this.deviceHandlers[device] = accessoryHandler;
      }
    } else {
      if (this.ignoreDevices.includes(device)) {
        this.log.info('Found device ' + device + ' but is marked as an ignored device. Ignoring.');
      } else {
        this.log.debug('Existing device ' + device + ' not found in ignoreDevices. Adding to system.');
        this.log.info('Adding new accessory:', device);

        // create a new accessory
        const configuredName = this.devices[device] && 'name' in this.devices[device] ? String(this.devices[device]['name']) : device;
        const accessory = new this.api.platformAccessory(configuredName, uuid);
        this.setContext(accessory, device);

        const accessoryHandler = new LutronHomeworksPlatformAccessory(this, accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);

        accessoryHandler.updateState(brightness);

        this.deviceHandlers[device] = accessoryHandler;
      }
    }
  }

  updateDevice(address: string, brightness: number) {
    const accessoryHandler = this.deviceHandlers[address];
    accessoryHandler.updateState(brightness);
  }

  processLine(line: string) {
    if (this.processKeypadLine(line)) {
      return;
    }
    if (line.includes('DL, ')) {
      this.log.debug('Received line:', line);
      const sections = line.split(',');
      const address = sections[1].substring(2, sections[1].length - 1);
      const brightness = parseInt(sections[2]);
      this.log.debug(address + ',', brightness + '%');
      this.updateLevel(address, brightness);

      if (address in this.deviceHandlers) {
        this.log.debug(address, ': Existing device. Updating characteristics.');
        this.updateDevice(address, brightness);
      } else {
        this.log.debug(address, ': New device. Adding to homebridge.');
        this.addDevice(address, brightness);
      }
    }
  }

  // A light command from HomeKit.
  setState(device: string, brightness: number, fadeTime: number) {
    if (this.learning) {
      this.learning.heard = true;
      if (brightness > 0) {
        this.learning.lights.add(device);
      }
    }
    this.fade(device, brightness, fadeTime);
  }

  private fade(device: string, brightness: number, fadeTime: number) {
    this.connection.write('FADEDIM, ' + brightness + ', ' + fadeTime + ', 0, [' + device + ']\r');
  }

  setContext(accessory: PlatformAccessory, device: string) {
    accessory.context.address = device;

    if (device in this.devices) {
      if ('name' in this.devices[device]) {
        if (this.devices[device]['name'] !== accessory.context.name) {
          this.log.info('Changing device %s name from %s -> %s', device, accessory.context.name, this.devices[device]['name']);
          accessory.context.name = this.devices[device]['name'];
        } else {
          this.log.debug('Device %s name in context matches name in config. No action taken.');
        }
      } else {
        this.log.debug('Setting name not set for device ' + device + '. Setting default name.');
        accessory.context.name = device;
      }

      if ('fadeTime' in this.devices[device]) {
        if (this.devices[device]['fadeTime'] !== accessory.context.fadeTime) {
          this.log.info('Changing device %s fade time from %s -> %s',
            device, accessory.context.fadeTime, this.devices[device]['fadeTime']);
          accessory.context.fadeTime = this.devices[device]['fadeTime'];
        } else {
          this.log.debug('Device %s fadeTime in context matches name in config. No action taken.');
        }
      } else {
        this.log.debug('Setting fadeTime not set for device ' + device + '. Setting default fadeTime.');
        accessory.context.fadeTime = this.defaultFadeTime;
      }
    } else {
      this.log.debug('Device ' + device + ' not found in devices. Setting default name and fadeTime.');
      accessory.context.name = device;
      accessory.context.fadeTime = this.defaultFadeTime;
    }

    this.api.updatePlatformAccessories([accessory]);
  }

  startDiscovery(): void {
    this.log.info('startDiscovery called - implement me!');
    // You can call discoverDevices or implement network logic here
    this.discoverDevices();
  }

  handleResponse(line: string): void {
    this.log.info('handleResponse called with:', line);
    // For now, just process the line
    this.processLine(line);
  }
}
