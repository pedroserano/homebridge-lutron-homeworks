import { PlatformAccessory, Service, CharacteristicValue, CharacteristicSetCallback, CharacteristicGetCallback } from 'homebridge';

import { LutronHomeworksPlatform } from './platform';

// How long a switch waits for the keypad LED to confirm a press before showing the LED's real state.
const LED_CONFIRM_MS = 2000;

// Turns "1:4:1", "[01.04.01]" etc. into the "01:04:01" form the processor reports.
export function normalizeKeypadAddress(address: string): string | null {
  const parts = address.match(/\d+/g);
  return parts && parts.length === 3 ? parts.map(part => part.padStart(2, '0')).join(':') : null;
}

// One HomeKit accessory per keypad, with one switch per button.
export class LutronKeypadAccessory {
  private readonly services = new Map<number, Service>();
  private readonly timers = new Map<number, NodeJS.Timeout>();
  private leds = '';

  constructor(
    private readonly platform: LutronHomeworksPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Lutron')
      .setCharacteristic(this.platform.Characteristic.Model, 'Homeworks Keypad')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, accessory.context.address);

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

    service.setCharacteristic(this.platform.Characteristic.Name, name);
    // Without ConfiguredName the Home app shows every switch under the accessory's name.
    const configuredName = this.platform.Characteristic.ConfiguredName;
    if (configuredName) {
      if (!service.testCharacteristic(configuredName)) {
        service.addOptionalCharacteristic(configuredName);
      }
      service.setCharacteristic(configuredName, name);
    }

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
