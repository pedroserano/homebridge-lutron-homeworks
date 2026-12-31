# homebridge-lutron-homeworks

Lutron Homeworks plug-in for [Homebridge](https://github.com/nfarina/homebridge) using RS232 (and now also ethernet for those with a Homeworks system with an ethernet port on it). This modification allows you to use either RS-232 or TCP/Telnet connections to your Lutron Homeworks system!

Got an old school Lutron Homeworks system? Don't want to pay $10,000+ to retrofit all of your dimmers for HomeKit? Then you're at the right place.

# Requirements

1. Check environment compatiblity for [Node SerialPort](https://serialport.io/docs/guide-platform-support).
2. Connect host system to the Lutron Homeworks board using RS232 or ethernet.
3. Check if you can successfully log into the system prior to installing the plugin (optional but recommended, see below)

# Installation

<!-- 2. Clone (or pull) this repository from github into the same path Homebridge lives (usually `/usr/local/lib/node_modules`). -->
1. Install homebridge using: `npm install -g homebridge`
2. Install this plug-in using: `npm install -g homebridge-lutron-homeworks`
3. Edit the plugin's settings in [homebridge-config-ui-x](https://github.com/oznu/homebridge-config-ui-x) in or update your configuration file manually. See example `config.json` snippet below.

This plugin was tested in docker using oznu's [docker-homebridge](https://github.com/oznu/docker-homebridge) image running on an Ubuntu 20.04 host.

# Configuration

ETHERNET Minimum configuration sample (edit `~/.homebridge/config.json`):

```
"platforms": [
    {
      "name": "Lutron Homeworks",
      "connectionType": "tcp",
      "host": "192.168.1.100",
      "port": 23,
      "loginRequired": true,
      "username": "lutron",
      "password": "jetski",
      "defaultFadeTime": 1,
      "platform": "LutronHomeworksEthernet"
    }
  ]
```

SERIAL Minimum configuration sample (edit `~/.homebridge/config.json`):

```
"platforms": [
    {
      "name": "Lutron Homeworks",
      "connectionType": "serial",
      "serialPath": "/dev/ttyUSB0",
      "baudRate": 115200,
      "loginRequired": true,
      "password": "jetski",
      "platform": "LutronHomeworksEthernet"
    }
  ],
```

Required fields if your Lutron Homeworks system requires authentication:

* `"loginRequired"`: Must be `"true"`
* `"password"`: Lutron Homeworks system password. (Default is `jetski`...don't ask why)

Optional fields:

* `"baudRate"`: `some number` // optionally sets the baud rate of the serial port (defaults to 115200)
* `"defaultFadeTime"`: `some number` // optional fade time in seconds to use for all discovered devices (defaults to 1 if omitted)
* `"devices"`: `[{ "address": "01:04:01:01:01", "name": "Formal Living", "fadeTime": 3 },...]` // optional list of devices with their name and specific fade times. This fade time overwrites defaultFadeTime.
* `"ignoreDevices"`: `["01:04:01:01:02",...]` //optional list of devices to ignore and not add into HomeKit
* `"fullDiscovery"`: `true` or `false` // optional; scan every possible address on startup to find new dimmers (defaults to false). Turn it on once after adding dimmers, then off again: the scan keeps the processor busy for a minute or more and lights won't respond until it finishes.

Sample configuration with optional values (edit `~/.homebridge/config.json`):
```
"platforms": [
        {
            "name": "Lutron Homeworks",
            "serialPath": "/dev/ttyUSB0",
            "loginRequired": true,
            "password": "jetski",
            "defaultFadeTime": 1,
            "devices": [
                {
                    "address": "01:04:01:01:01",
                    "name": "Formal Living"
                },
                {
                    "address": "01:04:01:01:02",
                    "name": "Powder Hallway",
                    "fadeTime": 5
                },
                {
                    "address": "01:04:01:01:04",
                    "name": "Family Room Lights"
                }
            ],
            "ignoreDevices": [
                 "01:04:01:01:05",
                 "01:04:01:01:06"
            ],
            "platform": "LutronHomeworksEthernet"
        }
    ],
```

# Fans

To show a switched fan as a fan instead of a light, add `"type": "fan"` to its entry in `devices`:

```
{ "address": "01:05:02:04", "name": "Master Bath Shower Fan", "type": "fan" }
```

It is on or off only, with no speed control. Changing the type replaces the accessory's light control, so add it back to any scenes and automations that used it.

# Keypads

Each keypad is one HomeKit accessory. Every button on it appears twice:

* A **programmable button**: pressing the physical button can run HomeKit automations (single press, double tap, hold). It works with no HomeWorks programming on the button. A single press is reported about half a second after release, to tell it apart from a double tap. Automations need a HomeKit home hub.
* A **switch**: shows the button's LED and presses the button from HomeKit.

To get only one of them, set `"show"` to `"button"` or `"switch"` (the default is `"both"`) on a keypad or on a single button. A button's setting wins over its keypad's. Removing a control also removes any automations that use it.

```
{ "address": "01:04:10", "show": "button", "buttons": [ { "number": 1 }, { "number": 2, "show": "both" } ] }
```

 Keypad addresses have three parts, `processor:link:keypad` (for example `01:04:10`).

* **Learn mode** (easiest): set `"learnKeypads": true`, restart, and press each button you want in HomeKit. Then set it back to `false`. Learned buttons are kept.
* **Config**: list them yourself:

```
"keypads": [
  { "address": "01:04:10", "name": "Entry", "buttons": [ { "number": 1, "name": "Welcome" }, { "number": 2, "name": "Goodnight" } ] }
]
```

* **Scan** (experimental): `"scanKeypads": true` sends `RKLS` to every keypad address and logs the ones that answer. It adds nothing: Lutron's protocol document does not say how a processor answers for an empty address, so compare the list with keypads you know about before relying on it.

A switch shows the state of its button's LED. Changing it simulates a press and release, only if the LED does not already match. If the LED does not change within 2 seconds the switch goes back to the LED's state, so buttons without LED feedback act as momentary switches. Turning a lit switch off only works if pressing that button again turns its scene off.

To remove a keypad, add its address to `ignoreDevices` and remove it from `keypads`.

# Keypad LEDs and toggling

For a button whose HomeWorks programming you removed, just set up its **Single Press** automation in the Home app. Press the button once: the plugin notes which Lutron lights HomeKit turns on in the next 3 seconds. After that:

* The button's LED is on while any of those lights is on, and off when all are off.
* Pressing it while any is on turns them off, without telling HomeKit. Pressing it while all are off runs your automation again, and relearns the lights.

If you change an automation, turn the button's lights off and press it once. Only lights controlled by this plugin can be learned. Avoid controlling other lights in those 3 seconds, or they will be learned too.

Set `"toggle": false` on a button or keypad to keep the LED but not toggle. To choose the lights yourself instead of learning them, give a button a `"lights": ["01:05:01:03"]` list. HomeWorks ignores LED commands for an LED that its own programming still drives.

# Arrow buttons

Holding a keypad's up or down arrow brightens or dims the lights of the last button pressed on that keypad, and letting go stops them. It uses the same lights as toggling: those learned from the button's automation, or its `"lights"` list. Fans are left alone. After a restart, press a button on the keypad before using its arrows. The arrows are buttons 24 (up) and 23 (down); if you add one of them to the keypad's `buttons`, it acts as an ordinary button instead.

# Requirements

Node 22.12 or newer (22 or 24). Releases up to 0.9.0 also run on Node 18 and 20.

# Pico remotes

With a Caseta Smart Bridge (L-BDG2) or Smart Bridge Pro (L-BDGPRO2), a 5 button or 2 button raise/lower Pico can control Homeworks lights. Holding raise or lower ramps them until you let go, and the on and off buttons switch them. Fans are not ramped.

1. Add the Pico to the Caseta bridge with the Lutron app.
2. In the Homebridge UI, open this plugin's settings. Under **Pico remotes**, press **Find my bridge**, then **Pair**, and press the small button on the back of the bridge when asked.
3. Each Pico is listed by its name from the Lutron app. Turn on the ones to use, and tick their lights or choose a keypad to follow.
4. Press **Save** and restart the plugin's child bridge.

With "follow a keypad", the Pico controls the lights of the last button pressed on that keypad. Turn off the on and off buttons if they run your own automations. Restart after adding a new Pico. Giving the bridge a fixed address in your router avoids having to set it up again if the address changes.

Without the settings screen, set `"caseta": { "host": "192.168.1.50" }` and list each Pico as `{ "name": "Bedroom Pico", "lights": ["01:05:02:02"] }` or `{ "name": "Chair Pico", "keypad": "01:06:05" }` under `"picos"`, with `"onOff": false` to use only raise and lower; the log asks for the bridge button on the first start. The certificate from pairing is kept in `lutron-homeworks-caseta.json` in the Homebridge storage folder.

# Lost connections

If the connection to the processor drops, or the processor isn't reachable at startup, the plugin retries after 1, 2, 5 and 10 seconds, then every 30 seconds. Once reconnected it turns monitoring back on and refreshes the state of known devices. Commands sent from HomeKit while disconnected are dropped, not queued.

# Keeping accessories in HomeKit

Homebridge deletes cached accessories (and with them their HomeKit rooms, scenes and automations) when no loaded plugin claims them. To avoid that:

* The `"platform"` value must be exactly `LutronHomeworksEthernet`. Any other value means the plugin never loads and its accessories are orphaned.
* Don't change device address formats or the bridge `username`. Accessories are identified by their address, and HomeKit treats a new bridge `username` as a brand new bridge.
* Start Homebridge with `-K` (keep orphans) so accessories survive if the plugin temporarily fails to load. In homebridge-config-ui-x this is the "keep orphans" option in the Homebridge settings.
* Upgrading from the original `homebridge-lutron-homeworks` package: the plugin and platform names changed, so accessories are re-created once and need to be assigned to rooms again.

Devices that don't respond during discovery are not removed. Cached accessories are restored at startup and update as soon as the processor reports their state. Only devices listed in `ignoreDevices` are removed.

# What the heck are "Addresses"?

Addresses are literally the address for a dimmer or switch. Don't worry if you don't know the addresses of the devices on your Lutron Homework network. This plugin will add all the discovered devices using the address as the device's name in HomeKit. You can then edit `config.json` as needed.

# What does this plugin do?

1. Plugin sends the `LOGIN, <password>` if `loginRequired` is `true`
2. Plugin sends the `DLMON` command to Lutron Homeworks so that we can observe when a dimmer's state has been changed
3. Plugin sends the `RDL, [<address>]` command, which returns a dimmer's current brightness level if a dimmer exists at `address`:
   1. On first install (no devices configured or cached yet), or when `fullDiscovery` is `true`, it sends this for every possible address to discover all the dimmers in the system
   2. Otherwise it only asks about devices it already knows, so their state is up to date within a second or two of startup
   
# What kind of wizardry is this?

This isn't wizardry. Just taking advantage of Lutron HomeWorks protocol. You can read more about the protocol [here](https://www.lutron.com/TechnicalDocumentLibrary/HWI%20RS232%20Protocol.pdf).

# Testing

1. First test your telnet connection manually:
   
   ```
   telnet 192.168.4.87 23
   ```
1. You should see the `LOGIN:` prompt. Type:
   
   ```
   lutron, jetski
   ```
1. You should see `login successful`. Now try some commands:
   
   ```
   DLMON
   ```
1. Once you confirm telnet works, restart Homebridge and check the logs for successful connection messages.

# Troubleshooting

- **Connection refused**: Check your IP address and port number
- **Timeout**: Verify your Lutron device is accessible on the network
- **Authentication failed**: Double-check your password
- **No response from device**: Some Lutron systems may need a slight delay after connecting before sending commands

-----
