import { PlatformAccessory, Service, CharacteristicValue, CharacteristicSetCallback, CharacteristicGetCallback } from 'homebridge';

import { LutronHomeworksPlatform } from './platform';

// How long a switch waits for the keypad LED to confirm a press before showing the LED's real state.
const LED_CONFIRM_MS = 2000;
// How long after a release to wait for a double tap before reporting a single press.
const DOUBLE_TAP_MS = 500;
// Reports of a press arriving this soon after HomeKit simulated one are taken to be its echo.
const ECHO_MS = 1000;

// Turns "1:4:1", "[01.04.01]" etc. into the "01:04:01" form the processor reports.
export function normalizeKeypadAddress(address: string): string | null {
  const parts = address.match(/\d+/g);
  return parts && parts.length === 3 ? parts.map(part => part.padStart(2, '0')).join(':') : null;
}

// One HomeKit accessory per keypad. Each button is a programmable button, which reports physical
// presses to HomeKit automations, and a switch, which shows the LED and presses the button.
export class LutronKeypadAccessory {
  private readonly services = new Map<number, Service>();
  private readonly timers = new Map<number, NodeJS.Timeout>();
  private readonly buttonServices = new Map<number, Service>();
  private readonly armed = new Set<number>();
  private readonly singlePresses = new Map<number, NodeJS.Timeout>();
  private readonly echoUntil = new Map<number, number>();
  private leds = '';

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

  // Adds the button, or renames it if it already exists.
  setButton(button: number, name: string) {
    this.accessory.context.buttons[button] = name;
    this.addService(button);
  }

  hasButton(button: number): boolean {
    return this.services.has(button);
  }

  private addService(button: number) {
    const name: string = this.accessory.context.buttons[button];
    const subtype = 'button-' + button;
    const service = this.accessory.getServiceById(this.platform.Service.Switch, subtype)
      || this.accessory.addService(this.platform.Service.Switch, name, subtype);

    this.setName(service, name);

    const buttonService = this.accessory.getServiceById(this.platform.Service.StatelessProgrammableSwitch, subtype)
      || this.accessory.addService(this.platform.Service.StatelessProgrammableSwitch, name, subtype);
    this.setName(buttonService, name);
    buttonService.setCharacteristic(this.platform.Characteristic.ServiceLabelIndex, button);
    this.buttonServices.set(button, buttonService);

    if (!this.services.has(button)) {
      service.getCharacteristic(this.platform.Characteristic.On)
        .on('set', (value: CharacteristicValue, callback: CharacteristicSetCallback) => {
          this.setOn(button, value as boolean);
          callback(null);
        })
        .on('get', (callback: CharacteristicGetCallback) => callback(null, this.isLit(button)));
      this.services.set(button, service);
    }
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
    const events = this.platform.Characteristic.ProgrammableSwitchEvent;
    if (report === 'KBP') {
      if (Date.now() >= (this.echoUntil.get(button) || 0)) {
        this.armed.add(button);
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

  private cancelSinglePress(button: number) {
    const timer = this.singlePresses.get(button);
    if (timer) {
      clearTimeout(timer);
      this.singlePresses.delete(button);
    }
  }

  private sendEvent(button: number, event: number) {
    this.singlePresses.delete(button);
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
