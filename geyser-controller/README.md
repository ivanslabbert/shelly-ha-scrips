# geyser-controller

Solar-surplus **on/off control for a geyser**, running on a Shelly 1 Mini Gen 3. It heats the
geyser **only from solar** during the day. If the sun wasn't enough, it does **one afternoon
heat-up** from the grid, giving enough hot water for the evening and the next morning. It never
heats from the grid at night.

Configured here for the **flat geyser** (3 kW, Shelly 1 Mini Gen3 at .22). It runs **blind** (the
input can't read the thermostat) and takes solar surplus **before** the house regulator
([house-diverter](../house-diverter/)). Everything lives in the `CONFIG` block at the top of
[geyser-controller.js](geyser-controller.js), so the same script drives any geyser with different
thresholds.

## What it does

Every 10 s it fetches **grid power** from a remote Shelly EM Gen3, and the house diverter's
current power, over HTTP, then switches the geyser relay. Solar ON and OFF use different
thresholds (2 kW available to turn on, more than 1 kW import to shed). Between them the relay
**holds**. That deadband, plus a debounce and a minimum on/off dwell, stops the 3 kW load
chattering when turning it on uses up the very surplus that triggered it.

## Wiring

| Signal | Connection |
|--------|------------|
| **Geyser element** | Relay `switch:0` on the Shelly 1 Mini Gen 3. |
| **Thermostat** | Optional. With `thermostat: true`, `input:0` ON = calling for heat (type `switch`, not `button`). With **`thermostat: false` (the flat's setting)** the controller is **blind**: demand is assumed, the real thermostat still cuts the element, and "reached temperature today" means the relay has been on for `reachedOnMin` (90 min ≈ 4.5 kWh) since 04:00. |
| **House diverter** | `CONFIG.house.url`, the house diverter's status endpoint (`kw` = power it is diverting). It counts as available surplus here, so this geyser gets surplus first. `null` = none. |
| **Grid power** | Remote **Shelly EM Gen3**, grid CT on the first input (`em1:0` / `act_power`, watts). Read over HTTP RPC at `CONFIG.em.url`. Sign convention: **import positive, export negative**. |

## Switching rules

| Rule | When | Relay |
|---|---|---|
| **Solar** | Daylight (`daylight`, 06:00–19:30), **available surplus ≥ `power.solarOnKw` (2 kW)**. Available = grid export + house diverter `kw`. | ON. Holds while import ≤ `power.importCapKw` (1 kW); sheds after `importCapDebounceTicks` above it. |
| **One cycle** | From 15:00 to 22:00 (`cycle`), if the tank hasn't been seen **full** today | ON from the grid, ignoring the import cap, **until the thermostat cuts out** (detected, see below). Capped at `cycle.maxMin` (180 min, a full 150 L reheat from cold). Then OFF. |
| **Night / otherwise** | Anything else | OFF. No grid heating at night. |
| **No clock** | No NTP (e.g. internet down after an outage) | ON, like a plain thermostat geyser, so it can't lock off. |
| **No demand** | Thermostat mode only (`thermostat: true`), input OFF | OFF immediately. |

Precedence each tick: no demand → off; else **cycle** → on; else **no clock** → on; else night or
grid unknown → off; else import cap → off; else solar → on; else hold if it's already on *for
solar*; else off.

### Detecting a full tank without a thermostat input

The flat's own load is visible on the grid. The script tracks a load proxy, `grid − house diversion`,
using the raw (unsmoothed) EM reading.

| Event | Meaning |
|---|---|
| Relay closes, proxy rises by about 3 kW | The element is heating. |
| Relay closes, proxy rises by less than 1 kW (2 readings) | The thermostat is already open, so the **tank is full**. |
| Relay on for 2 min or more, proxy drops by 2.1 kW or more and stays down for 2 readings | Possible cut-out. **Probe:** the relay goes off for about 40 s. If the proxy drops a *further* 3 kW, the element was still drawing (a cloud or another load caused the drop) and heating resumes, bypassing the dwell. If there's no further change, the **tank is full**. |

Once the tank is full, the cycle is done for the day. Solar may retry after `detect.refillHoldMs`
(1 h), to reheat after showers or a wash. If the tank is still full, the switch-on check notices
within a minute.

**Sizing (150 L, about 60 °C).** A normal day for 2 people is about 85 L of hot water, or about 6 kWh
including standby loss. A wash day with a warm load in the large top loader is about 145 L, or about
9 kWh. A full tank holds about 7.3 kWh, so heating until full once a day covers evening and morning
showers plus a wash. A full reheat from cold takes about 2.5 h at 3 kW, which is why the cycle is
capped at 3 h. With `detect.enabled: false`, the old fixed rule applies instead: relay on for
`reachedOnMin` (90 min) counts as hot.

## Persistence & startup

- The **"reached temperature at least once today"** memory is stored in **KVS**, so it survives
  power outages. It resets each day at `resetHour` (≈04:00 local) — tracking whether the tank got
  hot during *today's* sunlight, so the afternoon last-resort fires reliably.
- A **30 s startup delay** after boot suppresses recording that memory, so a thermostat-input
  transient right after power is restored isn't misread as "tank already hot today". Relay control
  itself runs immediately.
- KVS is only written **on change** (flag flip or day rollover) to spare flash write cycles.

## Faults (Shelly app)

| Component | Shows |
|---|---|
| `boolean:200` Flat geyser fault | OK / FAULT |
| `text:200` Flat geyser faults | `OK`, or `grid` (EM unreachable), `house` (house diverter endpoint silent: dimmer or its script down), `clock` (no NTP), `kvs` |
| `number:200` Flat heating today | relay minutes since 04:00 |
| `group:200` Flat geyser | all of the above |

A fault must persist 60 s before it's raised. For push alerts, use a Smart Control scene: *Flat geyser
fault is true* → *Send notification*.

## CONFIG

All the power thresholds live together in the **`power`** block (everything in **kW**) — the main
knobs to set for your install:

| `power.*` key | Meaning |
|---------------|---------|
| `geyserKw` | Element rating (kW). Keep `importCapKw + solarOnKw ≥ geyserKw`, or the relay will cycle (the script warns at startup). |
| `solarOnKw` | Available surplus ≥ this, in daylight → heat from solar. |
| `importCapKw` | While solar heating, import > this (debounced) → shed. |

The rest:

| Key | Meaning |
|-----|---------|
| `em.url` | Remote EM Gen3 RPC URL, e.g. `http://<EM_IP>/rpc/EM1.GetStatus?id=0`. |
| `em.timeoutS` | HTTP request timeout (seconds). |
| `em.scale` | `act_power` sign multiplier; set `-1` if your CT reads reversed. |
| `em.smoothAlpha` | EMA factor for grid power (0–1; higher follows faster). |
| `gridMaxAgeMs` | A grid reading older than this is treated as **unknown**. |
| `daylight`, `cycle`, `resetHour` | Solar window, afternoon-cycle window (local minutes of day), and the hour the daily on-time resets. |
| `switchId`, `inputId` | Component ids on this device. |
| `sampleMs`, `startupDelayMs`, `minDwellMs` | Loop interval, boot guard, anti-chatter dwell. |
| `importCapDebounceTicks` | Ticks the import cap must hold before shedding. |
| `kvsKey` | KVS key for the persisted state (`{day, reached, onS, cyc}`). |
| `house.url`, `house.maxAgeMs` | House diverter status endpoint and its freshness limit. |
| `thermostat`, `onTimeSaveMs` | Blind mode; how often on-time is persisted. |
| `detect.*` | Full-tank detection: step size (`stepFrac`), "no load" threshold (`noneFrac`), settle time (`minOnMs`), solar retry hold (`refillHoldMs`). `reachedOnMin` applies only when detection is off. |
| `vc.*`, `faultDelayMs` | Virtual-component ids for fault reporting and the fault debounce. |

## My setup (flat geyser)

| | |
|---|---|
| Controller | Shelly 1 Mini Gen 3; `switch:0` → geyser element, `input:0` → thermostat |
| Meter | Remote Shelly EM Gen3, grid CT on `em1:0` |
| Element | ~3 kW (`power.geyserKw`) |
| Goal | 2 people. Heat from solar only; one afternoon top-up if the sun wasn't enough; never heat from the grid at night. |

**Adapting it for your own geyser:**
- Set `power.geyserKw` to your element rating.
- Set `solarOnKw`, the surplus needed to start, and `importCapKw`, the grid draw tolerated while solar
  heating.
- Set `reachedOnMin` for your household's daily hot water.
- Keep `importCapKw + solarOnKw ≥ geyserKw`.

## Install

1. On the **Shelly 1 Mini Gen 3**: set `switch:0` **power-on default = off** (and `input:0`
   **type = switch** if a thermostat is wired). Create the virtual components above.
2. Set `CONFIG.em.url` to the EM Gen3's IP; confirm the grid CT is component id 0 (`em1:0`).
3. Deploy: `node tools/deploy.js 192.168.1.22 geyser-controller/geyser-controller.js geyser-controller`
   (lints, strips comments, uploads in chunks, enables **Run on startup**, starts).
4. Watchdog schedule: `Schedule.Create {"enable":true,"timespec":"0 */5 * * * *","calls":[{"method":"Script.Start","params":{"id":1}}]}`.

## First-run checklist

- **Check the sign** (`debug: true`): while exporting, the log's `gridW` should be **negative**.
  If it's positive while you're exporting, set `CONFIG.em.scale = -1`.
- **Watch the log**: each tick prints `gridW / houseKw / onMin / faults / m / reached / gridFresh /
  capOff → ON <reason> | OFF`. Set `debug: false` once you're happy.
- **EM unreachable** is safe. A stale or dead meter is treated as *unknown*, so solar heating stands
  down, but the afternoon cycle still runs and guarantees hot water.

## Tests

Logic is covered by [geyser-controller.test.js](geyser-controller.test.js) via the built-in Node
test runner (see the root [README](../README.md#testing)):

```sh
npm test
```

[harness.js](harness.js) loads the device script with mocked `Shelly` / `Timer` / `print` globals
— a method-dispatching `Shelly.call` (HTTP.GET / KVS / Switch.Set), a component-status map, and an
injectable clock. The suite covers:

- **Policy:** solar threshold, daylight window, hold only for solar, the debounced import cap, the
  cycle window and top-up target, no heating at night, the no-clock fallback, and grid-unknown
  behaviour (tested as pure functions).
- **tick() scenarios:** a sunny day (on, hold, shed), a cloudy day (one cycle, then off), the evening
  (off), no redundant switching, minimum dwell and force-bypass.
- **Persistence & boot** — daily reset, write-on-change, the 30 s startup guard, and KVS
  missing / corrupt / existing values.
- **Async grid fetch** — JSON parsing, transport / non-200 / bad-JSON / null handling, CT-sign
  flip, the in-flight overlap guard, stuck-request re-issue, and staleness.

> Note: `Shelly.call` / `getComponentStatus` are mocked, so a wrong RPC method, component id, or
> EM URL still passes tests but fails on-device — verify on real hardware.
