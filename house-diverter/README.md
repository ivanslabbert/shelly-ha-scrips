# house-diverter

Solar diverter **and** geyser-1 temperature keeper for two 3 kW house geysers on one phase-angle
power regulator. It runs on a **Shelly Dimmer 0/1-10V PM Gen3**, whose 0-10 V output drives the
regulator.

- Soaks up solar export by modulating the regulator (grid held at 0 kW). The flat geyser gets
  surplus first, see [geyser-controller](../geyser-controller/).
- Keeps geyser 1 at a **scheduled minimum** (`g1_min`): **10 °C** 22:00–04:00, **50 °C**
  04:00–10:00, **55 °C** 10:00–20:00, **50 °C** 20:00–22:00. It imports from the grid if it has to.
- Enforces a **hard 65 °C maximum**. Geyser 1's thermostat is set to **90 °C**, so this software limit
  is what stops the tank overheating on sunny days.
- **Pasteurises** at 60 °C if the tank hasn't reached 60 °C in the past 7 days. Solar heating
  counts. The date is kept in KVS, so it survives power cycles, firmware and script updates.
- Gives the staging controller on .24 ([g2-controller](../g2-controller/)) what it needs to switch the
  geyser 1 and geyser 2 contactors, and counts whichever elements are connected.
- Reports faults to the Shelly app through virtual components.

## Hardware

| | |
|---|---|
| Controller | Dimmer 0/1-10V PM Gen3 (.23). `light:0` 0-10 V → regulator. The dimmer's relay is **not** in the power path (the load is too big). |
| Sensors | Two DS18B20s on the add-on, each clamped to a tank's brass outlet fitting: `temperature:100` geyser 1, `temperature:101` geyser 2 |
| Elements | New geysers 2026-12-25, **3 kW each** (~18 Ω): measured 3.2 kW (geyser 1) and 3.15 kW (geyser 2) at ~240 V |
| Circuit | The regulator is on a **20 A circuit: never above 18 A** (see the current limit below) |
| Diversion | The PI runs on the EM Gen3 (.21, [em-diverter](../em-diverter/)). Every 1 s it calls `GET /script/1/div?kw=<kW>`, and gets back `{applied, max}` for its anti-windup. The dimmer applies the command **on arrival**, not on its next 2 s tick. |
| Geyser 1 | Contactor on a 1 Mini Gen3 (.25, no script), read over HTTP (switched by .24) |
| Geyser 2 | Contactor on a 1 Mini Gen3 (.24, the staging controller), read from its status endpoint |
| Flat watch | The flat controller's script on .22, polled every 60 s |

## How it decides

Several demands are computed each 2 s tick, and the **largest wins** (`u`):

| Demand | Meaning |
|---|---|
| `uDiv` | Wanted diversion kW from the EM, as a % of connected element kW (3.2, 3.15, or 6.35 with both). 0 if the EM has been silent for 10 s. |
| `uTemp` | P controller with loss feed-forward around the scheduled setpoint (`temp.sched`): `u = u0(SP) + (SP − T)/bandC × 100`. Here `u0` is the static loss at SP as a % of `g1Kw`, so at the setpoint the output exactly balances the loss and the tank **settles at the setpoint**. The schedule covers the whole day (`win` 00:00–24:00); with an unknown clock it uses the highest setpoint. |
| G1 guarantee | **Off** (`g1MinKwh: 0`) since 2026-12-25. When on: 100 % after 15:00 if geyser 1 got less than `g1MinKwh` today (estimated), **unless the pipe sensor itself reads at or above the current setpoint**. The pipe can only read below the tank, so a hot reading is proof enough. |
| Pasteurise | 100 % between 13:00 and 22:00 if the tank hasn't reached `past.targetC` (60 °C) in `past.everyDays` (7), by any means (solar counts). The date (`hdiv.p` in KVS) is written as soon as 60 °C is reached, then at most hourly. With no history, the 7 days count from first boot. |
| **Hard maximum** | With geyser 1 connected and at `temp.maxC` (65 °C) or above, **everything is overridden to 0 %**, including solar, the G1 top-up and pasteurisation. Heating resumes below 63 °C. .24 then moves the solar to geyser 2. Geyser 2 alone at `g2.maxC` (68 °C, `g2_max`) also forces 0 % (a backstop for .24). |
| **Current cap** (last) | `u` never exceeds the level at which the elements that **may** be connected draw 18 A. |

- `u` is a percentage of the **connected** element power. That keeps the PI's gain the same whichever
  geysers are connected (closed-loop tests at 3.2 kW and 6.35 kW: settles in about 1 min, grid ripple
  ±50 W with one element, ±110 W with both).

### Current limit (20 A circuit, never above 18 A)

For resistive elements the regulator current is `I = √(u/100) × V × Σ(1/R)`. `u` is linearised in
power by the curve. `V` is the dimmer's own supply-voltage reading + 2 % (253 V if it can't read it),
and R is 18 Ω per element (`amps.*`).

| Connected | Full-output current at 245 V | Cap |
|---|---|---|
| One 3 kW element | 13.9 A | none (100 %) |
| Both | 27.8 A | about 41 % (≈ 2.6 kW in total) |

- **Geyser 2's relay unknown:** counted as connected during the first 150 s after boot, and for 150 s
  after the last good reading. Its ON self-expires after 120 s.
- **Geyser 1 unknown:** counted as connected, as always.
- **What the EM is told:** the deliverable maximum (`connected kW × cap`), so its PI can't wind up
  against the cap.

.24 never connects both: within 18 A both together absorb less (2.6 kW) than one element alone
(3.2 kW). The cap is the backstop if both are ever on, for example switched in the app.
- **Why a selector:** when exporting, diversion wins and pulls export to zero. When the tank is cold and
  there's no surplus, the temperature band wins and imports. There are no mode switches, and the handover
  is smooth.
- **Anti-windup:** the temperature controller has no integral. The EM's PI tracks the kW the dimmer
  actually applied, so it neither winds up against the 65 °C limit nor drops out when the temperature
  controller leads.
- **Output:** `u` goes through the calibrated `out.curve`, then to `Light.Set` brightness. This corrects
  for the regulator's non-linear response, its cut-off above 0 V, and saturation below 10 V.
- **On/off:** the output switches on at 1 % (brightness 25, at the cut-off) and off only when
  nothing is wanted (`u` = 0, as soon as the grid tips into import).
  - Between brightness 24 (no power) and 28 (3 %, about 100 W of a 3.2 kW element) each whole step
    is about 25 W, if the regulator conducts smoothly there. The recalibration with the new elements
    will show this.
  - Until 2026-12-25 the thresholds were 3 % on and 1 % off.
- **Below the switch-on point:** while the output waits, the dimmer reports the requested kW as
  applied, not 0, so the EM's integral can build up to the switch-on point.
  - Before 2026-12-25 it reported 0. The EM read that as limiting and held its integral down, so the
    output only switched on with about 250–350 W of export. Anything less was exported, and the
    output jumped between 0 and 28 %.
  - Now, at marginal surplus, the output cycles between off and the floor, using the surplus on
    average.
  - While the output is off, the published diversion (`kw`, read by the flat) is 0.

### Controller range from the static loss

| Setpoint | Static loss (20 °C ambient) | `u0` (of 1.88 kW) | 100 % at or below | 0 % at |
|---|---|---|---|---|
| 50 °C, UA 2.0 W/K (new tank, 2026-12-25) | 60 W, 1.4 kWh/day | 1.9 % (of 3.2 kW) | 48.0 °C | 50.04 °C |
| 55 °C, UA 2.0 W/K | 70 W, 1.7 kWh/day | 2.2 % | 53.0 °C | 55.04 °C |

The point where demand reaches 0 sits just above the setpoint (`SP + bandC × u0`). The tank settles
at the setpoint because the output there exactly matches the loss. At 10:00 the jump from 50 to
55 °C takes about 28 min at full power, usually covered by solar.

### Tank temperature (sensor on the outlet fitting)

The DS18B20 is bound with copper wire and thermal paste to the **brass outlet fitting screwed into
the tank**, and insulated, so it reads the tank-top temperature directly. With
`tank.sensorIsTank: true` (the default since 2026-11-16), `tEst` **is** the sensor reading plus
`sensorOffsetC` (0). All control acts on it: temperature demand, the 65 °C limit, pasteurisation, and
the staging on .24.

**Why the change (2026-11-16):** the model had counted 6.1 kWh into geyser 1 that day and showed
59.9 °C, while the sensor read 28 °C and the water was cold. The leaking tank loses heat far faster
than any static UA can describe, so a model can't track it.

The model below now only **bridges a missing sensor**: it carries on from the last reading and
resyncs when the sensor returns. It drives everything only if `sensorIsTank` is false:

- **Heat in:** `u × g1Kw` (1.88 kW, measured; 1.87 kW again via the .25 contactor on 2026-11-15) over a
  150 L tank, counted **only while geyser 1's contactor is closed**.
- **Static loss:** `UA × (T − ambC)`, 20 °C ambient. Geyser 1 has had an internal leak since
  2026-11-15 (wet insulation), so `uaWK` starts at 6.0 W/K instead of a healthy tank's ~2.
- **Learning UA:** at each long-draw correction at least 2 h after the previous one, the drift
  (model before the draw − pipe peak) is divided by the loss integral since then. 30 % of that
  correction is applied, clamped to 1.5–20 W/K, persisted (KVS `a`) and logged. Draw dilution and
  heat-in errors also land in UA, which errs towards more heating.
- **Cap:** never above `thermostatC` (90 °C, the real thermostat setting). In practice the 65 °C
  maximum stops heating long before that.
- **Draw correction:** a pipe rise of 1 °C within 60 s means a draw. When the pipe starts cooling, the
  estimate is set to the pipe's peak. Draws of `drawMinS` or longer correct it either way; shorter draws
  only raise it. The pipe reading is also a floor: the tank can't be colder than the pipe.

The estimate is persisted, and on boot it's aged by the real elapsed time. If the dimmer boots
before NTP has synced, it starts conservatively. When the clock arrives (within 10 min), it re-ages the
stored value and keeps the higher of the two. Nothing is saved until the clock is valid, so a reboot
can't overwrite a good value.
While it waits (up to 60 s), the temperature demand is held off, so a power cut doesn't cause a
short full-power burst. With no clock or no stored
value, it starts at 52.5 °C, so geyser 1 gets a short top-up rather than being assumed hot. Tune
`tank.*` from the logs. (Model mode only; with the sensor, `tEst` is the reading.)

### Contactors (staging on .24)

The staging controller on .24 ([g2-controller](../g2-controller/)) switches both contactors from this
script's status endpoint (`g1`, `g2`, `need`, `src`, `u`, `uDiv`, `tEst`, `sp`, `em`, `want`,
`tG2`). The dimmer
polls one contactor per tick, so each is read every 4 s:

- `g1.url`: .25 `Switch.GetStatus`. Unknown for 15 s → **assumed connected** (conservative for the
  current cap); `g1` fault after 3 failures.
- `g2.url`: .24 `/script/1/status` `{output, force}`. Unknown for 15 s → assumed off for the power
  calculation, but **connected for the current cap** (see above); `g2` fault.
- Geyser 2's tank temperature (`temperature:101`) is published as `tG2`. If it's missing, the
  `sensor2` fault is raised and .24 doesn't use geyser 2.

With geyser 1 disconnected:
- Only diversion drives the output, so the regulator feeds geyser 2 alone.
- Temperature, top-up and pasteurise demands don't drive it; they set `need`, and .24 reconnects
  geyser 1.
- The 65 °C limit doesn't block geyser 2.
- With `force` (geyser 2's weekly grid pasteurisation), the output is 100 % (mode `g2past`).

With nothing connected, diversion is 0 and the EM is told `max: 0` (it keeps its last non-zero
maximum). `want` still shows the kW the EM asks for. .24 uses it as its surplus signal to reconnect a
geyser.

## Faults and the Shelly app

| Component | Shows |
|---|---|
| `boolean:200` House diverter fault | OK / FAULT |
| `text:200` House diverter faults | `OK`, or codes: `em` (no diversion command from the EM for 60 s), `sensor` (geyser 1 DS18B20 missing), `sensor2` (geyser 2 DS18B20 missing), `clock` (no NTP), `g1` / `g2` (contactor status not answering), `flat` (flat controller script not running), `light` (Light.Set failing), `kvs` (persistence failing), `overtemp` (estimate ≥ maxC + 3 °C) |
| `enum:200` House heating mode | idle / divert / temp / g1guar / past / hot |
| `number:200` Geyser 1 est. temp | °C |
| `number:201` Regulator demand | % |
| `group:200` House geysers | all of the above |

- A fault must persist 60 s before it's raised.
- **Push alerts:** in Shelly Smart Control, create a scene with the condition *House diverter fault is
  true* and the action *Send notification*.
- Turn on the app's device-offline notifications for .21–.25. A powered-off dimmer can't report its own
  fault, but the flat controller will show `house`.

Status JSON (read by the flat controller): `http://192.168.1.23/script/1/status`

## Failure behaviour (it never latches off)

| Failure | Behaviour |
|---|---|
| Power outage | Outputs come up **off** (`initial_state`). The script runs on startup, and the first commands are always sent and then re-asserted. A Shelly schedule also calls `Script.Start` every 5 min as a watchdog (it needs a valid clock). |
| EM / Wi-Fi down | No command for 10 s, so diversion goes to 0 and geyser 2 drops. The temperature controller and guarantees keep running. The EM keeps retrying every tick. |
| No clock | The temperature window is treated as open. Guarantees pause. |
| Sensor missing | The estimate runs on the model alone. Fault `sensor`. |
| This script dies | The light drops within `toggle_after` (120 s) and the contactor within 300 s. The schedule restarts the script. |
| **Dimmer dead** | 0 V, so the regulator is off and **both house geysers are cold**. Manual override: if the dimmer still works, stop the script in the app and set the light to 100 %. For real cover, have an electrician fit a bypass/changeover so geyser 1 can be fed directly. |

## Install

1. Create the virtual components above (`Virtual.Add`) and `group:200`.
2. `Light.SetConfig`: `transition_duration: 0.5` (each `Light.Set` also sends `out.transitionS`; the firmware rejects anything below 0.5 s), `initial_state: "off"`. Keep `range_map` at `[0,100]`.
3. Run the calibration sweep (below) and paste the result into `out.curve`.
4. Deploy: `node tools/deploy.js 192.168.1.23 house-diverter/house-diverter.js house-diverter`.
5. Add the watchdog schedule:
   `Schedule.Create {"enable":true,"timespec":"0 */5 * * * *","calls":[{"method":"Script.Start","params":{"id":1}}]}`

## Calibration

`out.curve` was calibrated on 2026-11-14 with the house load steady. The regulator cuts off at about
25 % brightness and reaches full power (**1.88 kW**) at 80 %, with a smooth S-shaped curve in between.
To redo it:

1. Switch off as much household load as possible, including the flat. Geyser 1 must be able to heat
   (its thermostat closed), so don't do this right after a long heating run.
2. Run `node tools/calibrate.js`. It takes 12–15 min, and the defaults are dimmer .23, EM .21 and
   flat .22.
   - It pauses both controllers (stops their scripts, disables their watchdog schedules, switches the
     flat off) and restores them at the end, even if it aborts.
   - Each brightness step is measured as OFF/ON/OFF. If the two OFF readings differ by more than
     150 W (another load switched), the pair is discarded and repeated. The median of 2 good pairs
     is kept.
   - It aborts if power collapses at high brightness, which means geyser 1's thermostat cut out.
3. Paste the printed `curve: [...]` into `CONFIG.out.curve`, run `npm test`, and redeploy.

## Tests

`npm test`: [house-diverter.test.js](house-diverter.test.js) via [harness.js](harness.js). It covers:
- curve, window and band helpers
- the selector, tracking, and no windup
- the tank estimate
- boot and persistence
- guarantees
- geyser 2 timing, dwell, bumpless switching, re-assert and expiry
- output hysteresis and re-assert
- EM silence and recovery after long outages
- fault debounce and virtual-component publishing
- the status endpoint
- **≤ 4 RPC calls in flight** (Shelly's limit is 5)

## Incident: fractional brightness ignored (2026-11-15)

After the dimmer's update to firmware 2.0.3, `Light.Set` **silently ignores fractional brightness**.
The call returns success, but the brightness doesn't change. Firmware 1.3.3 accepted fractions.
- The light stayed at its last whole-number brightness (80, full power).
- Geyser 1 heated at full power from about 04:00 to 06:07 while the controller asked for about 10 %.
- The tank estimate missed about 4 kWh, so the real tank probably reached about 75–79 °C.

**Fixes:**
- `out.wholeSteps: true` rounds every brightness.
- `checkLight()` reads the light back each tick. A mismatch triggers a resend, and if it lasts 60 s
  it raises the `light` fault.

The estimate was corrected to 78 °C by hand, so the 65 °C maximum holds heating off until the tank
cools.

## Power-cut test (2026-11-14)

The breaker for .21, .23 and .24 was switched off. When power returned, all three were back online
within about 15 s. Geyser 2's contactor came up off, and the dimmer's script was running after 9 s.
The tank estimate was re-aged from its stored value, and the system was idle with the regulator off
about 25 s after power returned. The only flaw was a brief full-power burst before the clock synced,
now prevented by the 60 s wait.

## Draw test (2026-11-14)

A hot-water draw at about 19:34 was detected within about 15 s.
- The pipe peaked at **59.1 °C**. It rose slowly during the draw, then kept rising for about 2 min after
  the flow stopped. The sensor is well mounted, so the lag comes from the pipe run and the flow rate.
- The draw ended when the pipe started cooling. The estimate moved from 60.9 to 59.1 °C.
- The estimate had been about 1.5 °C high, because the model assumed 2 kW. The calibration measured
  1.75 kW, and `g1Kw` is now set to that.
