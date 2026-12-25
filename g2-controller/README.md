# g2-controller

The **house geyser staging controller**. It runs on geyser 2's **Shelly 1 Mini Gen3** (.24) and
decides which house geyser is on the shared phase-angle regulator.

**Exactly one geyser at a time.** Since 2026-12-25 both geysers have **3 kW elements** (about 13–14 A
each at full output). The regulator is on a **20 A circuit that must never carry more than 18 A**, so
both at full output (about 28 A) is not allowed. Within 18 A, both together absorb only about 2.6 kW,
less than one element alone (3.2 kW). So one at a time is also the faster way to use surplus. The
dimmer's current cap is the backstop if both are ever on.

| Contactor | Driven by | Fail-safe |
|---|---|---|
| Geyser 2 | Local relay (NO) | Every ON carries `toggle_after: 120`, re-asserted every 30 s. Power-on default off. |
| Geyser 1 | .25 over HTTP (NO, no script) | Every OFF carries `toggle_after: 300`, re-asserted every 60 s. Power-on default **on**. |

## Break-before-make interlock

- **Closing geyser 2:** geyser 1 is sent OFF first. Geyser 2 closes only once .25 has been **read
  back** as off, in a later poll than the acknowledged OFF.
- **Keeping geyser 2 on:** needs a fresh "geyser 1 is off" reading (≤ 10 s old) and an acknowledged
  OFF re-assert within 120 s. Otherwise geyser 2 opens. So it always opens before geyser 1's OFF can
  expire (at least 180 s left).
- **Geyser 1 seen on while geyser 2 is on** (for example switched in the app): geyser 2 opens at
  once and the `g1` fault shows for 10 min.
- **Closing geyser 1:** only after geyser 2's relay reads off.
- **Script dead:** geyser 2's ON lapses within 120 s; geyser 1's OFF lapses no earlier than 240 s
  after its last re-assert.
- **No lockout:** if geyser 2 hasn't closed within 30 s of being asked, geyser 1 comes back and the
  staging pauses for 10 min.

## Which geyser

Every 4 s it reads the [house-diverter](../house-diverter/) status (`src`, `u`, `uDiv`, `tEst`, `sp`,
`em`, `need`, and **`tG2`**, geyser 2's outlet-fitting sensor), then .25's relay.

| Mode | Connected | When |
|---|---|---|
| **norm** | geyser 1 | default, and every fallback |
| **store** | geyser 2 | diversion has led for 60 s, geyser 1 is ≥ `store.aboveC` (58 °C) or at its 65 °C limit with surplus, and geyser 2 is below 62 °C (`g2.maxC` − `g2.hystC`) |
| **past** | geyser 2, forced to 100 % by the dimmer | geyser 2's sensor hasn't read ≥ 60 °C for 7 days, 13:00–22:00 |

- **Leaving store** happens when any of these is true:
  - geyser 1 needs heat, or drops below 56 °C
  - geyser 2 reaches 65 °C (full)
  - the EM link is down
  - there's been no diversion for 5 min
- **Pasteurisation:**
  - Geyser 1 comes first whenever it needs heat.
  - Any 60 °C reading, from solar or grid, restarts the week. It's persisted to KVS `g2c` `{p, f}` at
    most hourly.
  - If geyser 2 doesn't reach 60 °C within 5 h, the `g2past` fault is raised and it retries the next
    day.
- **No geyser 2 sensor** (`tG2` null, and the dimmer shows `sensor2`): geyser 2 isn't used.
- **Dimmer status older than 15 s, or `enabled: false`:** geyser 1 only.

Dwells: geyser 2 stays off at least 5 min; geyser 1 stays on at least 5 min after reconnecting.

## Status and faults

**Status endpoint** `http://192.168.1.24/script/1/status` returns
`{output, force, mode, g1, past, faults}`. The dimmer polls it for geyser 2's relay and for `force`.

**Faults:** `boolean:200` / `text:200`, in `group:200` "House geyser 2".

| Code | Meaning |
|---|---|
| `house` | dimmer status silent for 60 s |
| `g1` | .25 not answering, or an interlock clash |
| `kvs` | KVS write failing |
| `g2past` | geyser 2 didn't reach 60 °C during pasteurisation |

**Recommended hardware backstop:** wire each contactor's coil through an auxiliary NC contact of the
other contactor (an electrical interlock). Then both can never be closed together, even if .25
reboots with geyser 2 on (its power-on default is ON) or someone switches it in the app.

Deploy: `node tools/deploy.js 192.168.1.24 g2-controller/g2-controller.js g2-controller`.
Tests: [g2-controller.test.js](g2-controller.test.js). Every test checks that both relays were never
on together.
