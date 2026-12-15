# WiEnergy energy community surplus to relay

Switch a boiler, heating rod or the SG-Ready contact of a heat pump on while the
WiEnergy renewable energy community (Vienna, Austria) expects a surplus.

## Problem (The Story)
Members of an energy community get the cheapest and greenest electricity when
they consume while the community produces more than it uses. WiEnergy publishes
a quarter-hourly surplus forecast for each community, but many members have no
home automation server. This script lets a single Shelly relay follow the
forecast on its own: no server, no cloud account, no API key.

## Persona
- Member of a WiEnergy energy community without PV of their own
- Owner of an electric boiler, heating rod or heat pump with SG-Ready input
- Installer setting up a simple, server-less load shift for a customer

## Files
- [`wienergy-surplus-relay_vc.shelly.js`](wienergy-surplus-relay_vc.shelly.js): forecast poller, relay control and Virtual Components

## Requirements
- Shelly Gen3/Gen4 or Gen2 Pro device with a relay output, scripting and
  Virtual Components (e.g. Plug S/M Gen3, 1 Gen3, 1PM Gen3, Pro 1)
- Tested on Shelly Plug M Gen3
- Internet access from the device
- Electrical connection of boiler, contactor or SG-Ready contact only by a
  qualified electrician

## Setup
1. Open the device web UI, go to **Scripts**, click **Library** and pick
   *WiEnergy energy community surplus to relay* (or create a script and paste
   the file).
2. Start the script and choose your community in the Shelly app in the
   dropdown *WiEnergy Gemeinschaft* (filled from
   `https://api.eeg-wienergy.at/api/v1/public/communities`). Alternatively set
   `communityId` before the first start; the choice in the app is kept across
   restarts.
3. Optionally adjust the `CONFIG` block (see *Configuration* below).
   Settings in the app take effect within one minute.
4. **Save**, **Start**, and enable **Run on startup**.

## Configuration
The script is kept short to save memory on small devices; this table
replaces the comments in the code. Values marked *app* are only initial
values – afterwards they are changed in the Shelly app. The component names
in the app are German (WiEnergy members are in Vienna).

| Key | Default | Meaning |
|---|---|---|
| `communityId` | `RC106901` | initial community (*app*) |
| `switchId` | `0` | relay output |
| `minOnMinutes` | `15` | minimum on-time once switched on |
| `startDelayMinutes` | `5` | random start delay on community surplus |
| `tariffDelayMinutes` | `20` | random start delay in SNAP/WiNAP and backup run |
| `mode` | `community` | `community`, `community_else_tariff`, `community_or_tariff`, `tariff`, `off` (*app*) |
| `emergency` | `off` | backup run: `off` or hour to be done by: `5`, `6`, `7`, `18`, `21` (*app*) |
| `emergencyMinutes` | `60` | backup run length when the run time is 0 |
| `fallbackMinutes` | `30` | community run that makes SNAP/WiNAP unnecessary that day (*app*) |
| `runMinutes` | `0` | run time at the end of SNAP/WiNAP and for the backup run, 0 = whole window (*app*) |
| `fullDetection` | `true` | boiler-full detection with power metering |
| `fullMinLoadW` / `fullBelowW` | `300` / `50` | load that must have been seen / threshold for "full" |
| `fullAfterMinutes` / `fullPauseMinutes` | `5` / `180` | time below threshold / pause after "full" |
| `ledRing` | `true` | plugs: LED ring colour follows the signal |
| `pollMinutes` | `10` | forecast polling (minimum 5) |
| `groupName` | `WiEnergy` | group name, the community name is appended |
| `api` | WiEnergy public API | base URL |

## Virtual Components
| Component | Meaning |
|---|---|
| Signal (text) | surplus / balanced / deficit / no reliable value / outdated, with the community balance, e.g. *Überschuss · +12,4 kW* |
| Status (text) | reason (community / SNAP / WiNAP), *boiler full*, time of the last update or the last error |
| Counter (text) | energy today by reason and community total, e.g. *Heute 2,35 kWh: Gem. 1,90 · SNAP 0,45 \| gesamt Gemeinschaft 120,4 kWh*; minutes on devices without metering; kept across restarts |
| Mode (enum, dropdown) | *community only* (default), *community, else SNAP/WiNAP*, *community and SNAP/WiNAP*, *SNAP/WiNAP only*, *off* (no automation; a relay the script switched on is switched off) – see below |
| Backup run (enum, dropdown) | *off* (default) or *done by 5 / 6 / 7 / 18 / 21 o'clock* – see below |
| Minimum community run (number, min) | in mode *community, else SNAP/WiNAP*: the window is skipped once the relay ran this long on community surplus that day (default 30) |
| Run time (number, min) | used for SNAP/WiNAP and the backup run; 0 = whole window; otherwise the relay runs only for this time at the **end** of the window, e.g. 90 → WiNAP from about 03:10–03:30 to 05:00, SNAP from about 14:10–14:30 to 16:00 (incl. random start spread) |
| Community (enum, dropdown) | the WiEnergy community; changing it renames the group and reloads the forecast |
| Group *WiEnergy &lt;community&gt;* | all of the above as one card, e.g. *WiEnergy EEG Bruckhaufen*; a group whose name starts with *WiEnergy* is reused (only renamed and refilled, never deleted), otherwise the first free group id from 200 is used. Tip: in the app, *Extract virtual group as device* shows it as its own device tile |

## How It Works
1. Every 10 minutes the script fetches `…/communities/<id>/current`.
2. Every minute it selects the interval that contains the current time.
3. If that interval has `go: true` (surplus with certainty *certain* or
   *likely*), the relay is switched on after a random delay of up to 5 minutes.
4. When the surplus ends, the relay is switched off after at least
   `minOnMinutes`, but only if the script switched it on.
5. After `expiresAt` (the forecast is not regenerated at night) or with
   `level: unavailable` nothing is switched on.

## Memory
Shelly keeps the script source in RAM; a script has about 25 KB. Measured on a
Plug M Gen3: about 15.6 KB used, 22.9 KB peak at start-up. Therefore the
script:
- reads the forecast by scanning the text instead of `JSON.parse`
  (only one letter and one number per quarter-hour are kept),
- uses one 60 s timer and flat callbacks (no nested closures),
- sets up its Virtual Components with a small own routine instead of
  `snippets/virtual-components-helper.shelly.js` (about 7 KB),
- avoids `Array.shift/unshift/splice/join/indexOf`, `String.charAt` and
  `parseFloat`, which are missing on some firmware,
- frees all set-up data after the start.

## Boiler full, LED ring, component budget
- **Boiler full:** on devices with power metering (e.g. Plug M Gen3, 1PM) the
  script notices when a real load (at least 300 W seen) drops below 50 W for
  5 minutes – the thermostat has switched off. It releases the relay, waits
  180 minutes and skips the SNAP/WiNAP fallback for that day. Inactive on
  devices without metering and for contactors or SG-Ready contacts.
- **LED ring:** plugs with `PLUGS_UI` (Plug S/M Gen3 …) show the signal as
  colour: green surplus, yellow balanced, red deficit, dim white outdated.
  Set `ledRing: false` to keep your own LED settings.
- **Component budget:** Shelly allows 10 Virtual Components per device,
  groups included. The script uses 9 (8 components and the group) and
  deletes components of earlier versions it no longer needs (only its own
  names). If components cannot be created, relay control still works.

## Backup run
For a boiler that is powered only through the Shelly: on days without
community surplus and without a SNAP/WiNAP window (e.g. every winter day until
WiNAP starts in October 2027) it would otherwise get no power at all. With a
backup run selected, the relay runs if it was on for less than the run time
(any reason, also manual) during the last 24 hours and the boiler was not
full – placed so that it is done at the selected hour. Without a run time it
runs `emergencyMinutes` (60).

## Modes and Austrian grid tariff windows
Since April 2026 Austrian grid operators charge a reduced grid energy price
(SNE-G-V) in fixed windows, for customers with a smart meter that is read out
quarter-hourly:

| Window | Period | Time (local) | From |
|---|---|---|---|
| SNAP (Sommer-Nieder-Arbeitspreis) | 1 Apr – 30 Sep | 10:00–16:00 | 1 Apr 2026 |
| WiNAP (Winter-Nieder-Arbeitspreis) | 1 Oct – 31 Mar | 23:00–05:00 | 1 Oct 2027 |

| Mode | Behaviour | Typical use |
|---|---|---|
| Community only | switch on community surplus only | optional extra load, e.g. heating rod next to a heat pump |
| Community, else SNAP/WiNAP | community surplus first; the SNAP/WiNAP window is used only on days without community surplus (less than the *minimum community run* setting and none expected later that day, day = 05:00–05:00) | loads that must run every day, e.g. a hot water boiler |
| Community and SNAP/WiNAP | community surplus and every SNAP/WiNAP window | loads that run as often as possible when cheap |
| SNAP/WiNAP only | pure time switch for the windows | members who do not want the forecast |

Starts in a tariff window are spread over `tariffDelayMinutes` (default
20) so that not all devices switch on at 10:00 or 23:00. Local time comes from
the device clock: set the device time zone to Europe/Vienna.

## Notes
- The forecast is provided without guarantee. Use your own PV surplus first;
  the community surplus is an additional offer.
- A relay switched on manually or by a schedule is never switched off by the
  script. To stop the automatic control, set the mode to *off*.
- Weather data of the forecast: Open-Meteo.com (CC BY 4.0).
- Questions about the forecast: info@eeg-wienergy.at
