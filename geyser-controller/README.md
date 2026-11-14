# geyser-controller

Solar-surplus **on/off control for a geyser**, running on a Shelly 1 Mini Gen 3. It heats the
geyser from spare solar while still guaranteeing usable hot water at key times: a midday top-up
for the washing machine, and an afternoon catch-up so there's hot water for evening/morning
showers without ever heating from the grid overnight.

Configured here for the **flat geyser** (3 kW, Shelly 1 Mini Gen3 at .22). It runs **blind** (the
input can't read the thermostat) and takes solar surplus **before** the house regulator
([house-diverter](../house-diverter/)). Everything lives in the `CONFIG` block at the top of
[geyser-controller.js](geyser-controller.js), so the same script drives any geyser with different
thresholds.

## What it does

On a fixed interval it reads the geyser **thermostat** (wired to a local input), fetches **grid
power** from a remote Shelly EM Gen3 over HTTP, and switches the geyser relay on or off. ON and
OFF use different thresholds (export to turn on, import to turn off), so between them the relay
**holds** — that deadband, plus power smoothing and a minimum on/off dwell, stops the ~3 kW load
chattering when turning it on eats the very surplus that triggered it.

## Wiring

| Signal | Connection |
|--------|------------|
| **Geyser element** | Relay `switch:0` on the Shelly 1 Mini Gen 3. |
| **Thermostat** | Optional. With `thermostat: true`, `input:0` ON = calling for heat (type `switch`, not `button`). With **`thermostat: false` (the flat's setting)** the controller is **blind**: demand is assumed, the real thermostat still cuts the element, and "reached temperature today" means the relay has been on for `reachedOnMin` (90 min ≈ 4.5 kWh) since 04:00. |
| **House diverter** | `CONFIG.house.url`, the house diverter's status endpoint (`kw` = power it is diverting). It counts as available surplus here, so this geyser gets surplus first. `null` = none. |
| **Grid power** | Remote **Shelly EM Gen3**, grid CT on the first input (`em1:0` / `act_power`, watts). Read over HTTP RPC at `CONFIG.em.url`. Sign convention: **import positive, export negative**. |

## Switching rules

**Switch ON** — the geyser is demanding heat **and** any of:

| Condition | Purpose |
|-----------|---------|
| available ≥ `power.onExportAnytime` (2 kW) | Strong surplus — use it any time. *Available = grid export + house diverter `kw`.* |
| after 10:00 **and** exported ≥ `power.onExportAfter10` (1 kW) | Mid-morning, less surplus is enough (washing-machine window). |
| after 11:00 | Unconditional top-up so the washing machine never runs cold. *Yields to the import cap below.* |
| after 15:00 **and** not yet hot today | Last-resort catch-up so there's hot water for the evening/morning. *Overrides the import cap.* |

**Switch OFF** — any of:

| Condition | Purpose |
|-----------|---------|
| not demanding heat | Tank satisfied — always wins, switches off immediately. |
| before 10:00 **and** imported > `power.importCapBefore10` (2 kW) | Don't pile load onto the grid early. |
| after 10:00 **and** imported > `power.importCapAfter10` (3 kW) | Looser cap once the sun is up. |

Precedence each tick: **satisfied tank** → off (thermostat mode only); else **after-15:00 last
resort** or **no clock** → on (beats the import cap); else **import cap** → off; else an **ON**
rule → on; else **hold**. With no clock (e.g. internet down after an outage) the geyser behaves like
a plain thermostat geyser, so it can't lock off. The import cap is skipped in that case because it
would otherwise cycle the relay every dwell period. The import cap is debounced (`importCapDebounceTicks`) so a brief spike from
another load doesn't shed heat.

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
| `geyserKw` | Your geyser element rating (kW). Set the ON export thresholds at or below this so a turn-on can be soaked up by solar; keep `importCap + onExport ≥ geyserKw` or the relay will cycle (the script warns at startup if not). |
| `onExportAnytime` | Export ≥ this → heat at any time of day. |
| `onExportAfter10` | Export ≥ this → heat after 10:00 (washing window). |
| `importCapBefore10` | Import > this before 10:00 → switch off. |
| `importCapAfter10` | Import > this after 10:00 → switch off. |

The rest:

| Key | Meaning |
|-----|---------|
| `em.url` | Remote EM Gen3 RPC URL, e.g. `http://<EM_IP>/rpc/EM1.GetStatus?id=0`. |
| `em.timeoutS` | HTTP request timeout (seconds). |
| `em.scale` | `act_power` sign multiplier; set `-1` if your CT reads reversed. |
| `em.smoothAlpha` | EMA factor for grid power (0–1; higher follows faster). |
| `gridMaxAgeMs` | A grid reading older than this is treated as **unknown**. |
| `t10`, `t11`, `t15`, `resetHour` | Times (local minutes-of-day; reset is an hour). |
| `switchId`, `inputId` | Component ids on this device. |
| `sampleMs`, `startupDelayMs`, `minDwellMs` | Loop interval, boot guard, anti-chatter dwell. |
| `importCapDebounceTicks` | Ticks the import cap must hold before shedding. |
| `kvsKey` | KVS key for the persisted state (`{day, reached, onS}`). |
| `house.url`, `house.maxAgeMs` | House diverter status endpoint and its freshness limit. |
| `thermostat`, `reachedOnMin`, `onTimeSaveMs` | Blind mode and the on-time "reached" rule. |
| `vc.*`, `faultDelayMs` | Virtual-component ids for fault reporting and the fault debounce. |

## My setup (flat geyser)

| | |
|---|---|
| Controller | Shelly 1 Mini Gen 3; `switch:0` → geyser element, `input:0` → thermostat |
| Meter | Remote Shelly EM Gen3, grid CT on `em1:0` |
| Element | ~3 kW (`power.geyserKw`) |
| Goal | Heat from solar surplus; hot water for the washing machine from ~10:00; ensure evening/morning shower water without overnight grid heating |

**Adapting it for your own geyser:** set `power.geyserKw` to your element rating, then the export
ON thresholds (how much surplus before heating) and the import OFF caps (how much grid draw before
backing off) — all in the one `power` block. Keep `importCap + onExport ≥ geyserKw` so the relay
doesn't cycle; the script logs a warning at startup if your thresholds are too tight for the
element.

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
- **Watch the log** — each tick prints `demand / gridW / m / reached / gridFresh / capOff /
  lastResort → ON|OFF`. Set `debug: false` once you're happy.
- **EM unreachable** is safe: a stale/dead meter is treated as *unknown*, so the export ON terms
  and the import cap both stand down and the geyser falls back to schedule-only heating
  (after-11:00 / after-15:00 + demand).

## Tests

Logic is covered by [geyser-controller.test.js](geyser-controller.test.js) via the built-in Node
test runner (see the root [README](../README.md#testing)):

```sh
npm test
```

[harness.js](harness.js) loads the device script with mocked `Shelly` / `Timer` / `print` globals
— a method-dispatching `Shelly.call` (HTTP.GET / KVS / Switch.Set), a component-status map, and an
injectable clock. The suite covers:

- **Decision ladder** — every ON/OFF rule, the export/import thresholds and time boundaries, and
  the grid-unknown / time-unknown fallbacks (tested as pure functions).
- **Precedence & hold** — last-resort beats the import cap, satisfied-tank wins, deadband holds,
  import-cap debounce, no-redundant-switching, and minimum-dwell / force-bypass.
- **Persistence & boot** — daily reset, write-on-change, the 30 s startup guard, and KVS
  missing / corrupt / existing values.
- **Async grid fetch** — JSON parsing, transport / non-200 / bad-JSON / null handling, CT-sign
  flip, the in-flight overlap guard, stuck-request re-issue, and staleness.

> Note: `Shelly.call` / `getComponentStatus` are mocked, so a wrong RPC method, component id, or
> EM URL still passes tests but fails on-device — verify on real hardware.
