import { PlatformAccessory, Service, CharacteristicValue, CharacteristicSetCallback, CharacteristicGetCallback } from 'homebridge';

import { LutronHomeworksPlatform } from './platform';

// How long a switch waits for the keypad LED to confirm a press before showing the LED's real state.
const LED_CONFIRM_MS = 2000;
// How long after a release to wait for a double tap before reporting a single press.
const DOUBLE_TAP_MS = 500;
// Reports of a press arriving this soon after HomeKit simulated one are taken to be its echo.
const ECHO_MS = 1000;

// The arrows at the bottom of a keypad.
const LOWER_BUTTON = 23;
const RAISE_BUTTON = 24;

// Turns "1:4:1", "[01.04.01]" etc. into the "01:04:01" form the processor reports.
export function normalizeKeypadAddress(address: string): string | null {
  const parts = address.match(/\d+/g);
  return parts && parts.length === 3 ? parts.map(part => part.padStart(2, '0')).join(':') : null;
}

// One HomeKit accessory per keypad. By default each button is a programmable button, which reports physical
// presses to HomeKit automations, and a switch, which shows the LED and presses the button.
export class LutronKeypadAccessory {
  private readonly services = new Map<number, Service>();
  private readonly buttons = new Set<number>();
  private readonly timers = new Map<number, NodeJS.Timeout>();
  private readonly buttonServices = new Map<number, Service>();
  private readonly armed = new Set<number>();
  private readonly singlePresses = new Map<number, NodeJS.Timeout>();
  private readonly echoUntil = new Map<number, number>();
  private readonly litAtPress = new Map<number, string[]>();
  private leds = '';
  private lastButton?: number;
  // The lights each arrow being held is ramping.
  private readonly ramping = new Map<number, string[]>();

  constructor(
    private readonly platform: LutronHomeworksPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Lutron')
      .setCharacteristic(this.platform.Characteristic.Model, 'Homeworks Keypad')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, accessory.context.address);

    // HomeKit needs this to number several programmable buttons on one accessory.
    const label = accessory.getService(this.platform.Service.ServiceLabel)
      || accessory.addService(this.platform.Service.ServiceLabel);
    label.setCharacteristic(this.platform.Characteristic.ServiceLabelNamespace,
      this.platform.Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS);

    for (const button of Object.keys(accessory.context.buttons)) {
      this.addService(Number(button));
    }
  }

  lastPressed(): number | undefined {
    return this.lastButton;
  }

  buttonNumbers(): number[] {
    return [...this.buttons];
  }

  // Kept with the cached accessory, so it survives restarts.
  learnedLights(button: number): string[] {
    return this.accessory.context.lights?.[button] || [];
  }

  setLearnedLights(button: number, lights: string[]) {
    this.accessory.context.lights = { ...this.accessory.context.lights, [button]: lights };
  }

  // Adds the button, or renames it if it already exists.
  setButton(button: number, name: string) {
    this.accessory.context.buttons[button] = name;
    this.addService(button);
  }

  hasButton(button: number): boolean {
    return this.buttons.has(button);
  }

  // Adds the button's services, and removes any the "show" setting no longer asks for.
  private addService(button: number) {
    const name: string = this.accessory.context.buttons[button];
    const subtype = 'button-' + button;
    const show = this.platform.getShow(this.accessory.context.address, button);
    this.buttons.add(button);

    const programmable = this.syncService(this.platform.Service.StatelessProgrammableSwitch, show !== 'switch', name, subtype);
    if (programmable) {
      programmable.setCharacteristic(this.platform.Characteristic.ServiceLabelIndex, button);
      this.buttonServices.set(button, programmable);
    }

    const service = this.syncService(this.platform.Service.Switch, show !== 'button', name, subtype);
    if (service && !this.services.has(button)) {
      service.getCharacteristic(this.platform.Characteristic.On)
        .on('set', (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
          this.setOn(button, value as boolean);
          callback(null);
        })
        .on('get', (callback: CharacteristicGetCallback) => callback(null, this.isLit(button)));
      this.services.set(button, service);
    }
  }

  private syncService(type: typeof Service.Switch | typeof Service.StatelessProgrammableSwitch,
    wanted: boolean, name: string, subtype: string): Service | undefined {
    let service = this.accessory.getServiceById(type, subtype);
    if (!wanted) {
      if (service) {
        this.accessory.removeService(service);
      }
      return undefined;
    }
    service = service || this.accessory.addService(type, name, subtype);
    this.setName(service, name);
    return service;
  }

  private setName(service: Service, name: string) {
    service.setCharacteristic(this.platform.Characteristic.Name, name);
    // Without ConfiguredName the Home app shows every service under the accessory's name.
    const configuredName = this.platform.Characteristic.ConfiguredName;
    if (configuredName) {
      if (!service.testCharacteristic(configuredName)) {
        service.addOptionalCharacteristic(configuredName);
      }
      service.setCharacteristic(configuredName, name);
    }
  }

  // Turns the processor's press, release, hold and double tap reports into one HomeKit event.
  // A hold starts with a press, and a double tap follows a press and release.
  handleButton(report: string, button: number) {
    // A button set up in the config is an ordinary button, whatever its number.
    if ((button === LOWER_BUTTON || button === RAISE_BUTTON) && !this.buttons.has(button)) {
      this.handleArrow(report, button);
      return;
    }
    const events = this.platform.Characteristic.ProgrammableSwitchEvent;
    if (report === 'KBP') {
      if (Date.now() >= (this.echoUntil.get(button) || 0)) {
        this.armed.add(button);
        this.lastButton = button;
        // Remembered now, so that lights this same press turns on are never turned straight off.
        this.litAtPress.set(button, this.platform.litToggleLights(this.accessory.context.address, button));
      }
    } else if (report === 'KBR') {
      if (this.armed.delete(button)) {
        this.cancelSinglePress(button);
        this.singlePresses.set(button, setTimeout(() => this.sendEvent(button, events.SINGLE_PRESS), DOUBLE_TAP_MS));
      }
    } else if (Date.now() >= (this.echoUntil.get(button) || 0)) {
      this.armed.delete(button);
      this.cancelSinglePress(button);
      this.sendEvent(button, report === 'KBH' ? events.LONG_PRESS : events.DOUBLE_PRESS);
    }
  }

  // While an arrow is down, ramps the lights of the last button pressed on this keypad.
  private handleArrow(report: string, button: number) {
    if (report === 'KBP' && this.lastButton !== undefined) {
      this.ramping.set(button,
        this.platform.startRamp(this.accessory.context.address, this.lastButton, button === RAISE_BUTTON));
    } else if (report === 'KBR') {
      this.platform.stopRamp(this.ramping.get(button) || []);
      this.ramping.delete(button);
    }
  }

  private cancelSinglePress(button: number) {
    const timer = this.singlePresses.get(button);
    if (timer) {
      clearTimeout(timer);
      this.singlePresses.delete(button);
    }
  }

  private sendEvent(button: number, event: number) {
    this.singlePresses.delete(button);
    // A single press with the button's lights already on turns them off instead of telling HomeKit.
    const lit = this.litAtPress.get(button) || [];
    if (event === this.platform.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS && lit.length > 0) {
      this.platform.turnOff(lit);
      return;
    }
    if (event === this.platform.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS) {
      this.platform.learnLights(this.accessory.context.address, button);
    }
    this.buttonServices.get(button)?.updateCharacteristic(this.platform.Characteristic.ProgrammableSwitchEvent, event);
  }

  private isLit(button: number): boolean {
    // LED digits: 0 off, 1 on, 2 and 3 flashing.
    return (this.leds[button - 1] || '0') !== '0';
  }

  private setOn(button: number, on: boolean) {
    this.cancelTimer(button);
    // A press toggles or re-activates whatever is programmed, so only press when the state should change.
    if (on === this.isLit(button)) {
      return;
    }
    this.echoUntil.set(button, Date.now() + ECHO_MS);
    this.platform.pressButton(this.accessory.context.address, button);
    // Buttons with no LED feedback never light, so this makes them behave as momentary switches.
    this.timers.set(button, setTimeout(() => this.showState(button), LED_CONFIRM_MS));
  }

  private showState(button: number) {
    this.cancelTimer(button);
    this.services.get(button)!.updateCharacteristic(this.platform.Characteristic.On, this.isLit(button));
  }

  private cancelTimer(button: number) {
    const timer = this.timers.get(button);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(button);
    }
  }

  updateLeds(leds: string) {
    this.leds = leds;
    for (const button of this.services.keys()) {
      this.showState(button);
    }
  }
}
