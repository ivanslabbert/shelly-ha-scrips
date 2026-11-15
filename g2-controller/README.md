# g2-controller

The **house geyser staging controller**. It decides which house geysers are on the shared phase-angle
regulator. It runs on geyser 2's **Shelly 1 Mini Gen3** (.24):

- **Geyser 2:** the local relay drives its contactor (normally open: energised = connected).
- **Geyser 1:** commanded over HTTP on its own Shelly (.25, which runs no script). Its contactor is also
  normally open, so .25 is set to `initial_state: on`, input detached, and **every OFF carries
  `toggle_after: 300`**. If this script, .24 or the network dies, geyser 1 reconnects within 5 min.

Every 4 s it reads the [house-diverter](../house-diverter/) status (`src`, `u`, `uDiv`, `tEst`, `sp`,
`em`, `need`) and then the EM's grid power (`http://192.168.1.21/rpc/EM1.GetStatus?id=0`). Only one
request is in flight at a time.

| Mode | Geyser 1 | Geyser 2 | When |
|---|---|---|---|
| **norm** | on | joins when diversion is saturated (≥ 95 % for 60 s) and geyser 1 ≥ its setpoint; off after 60 s at ≤ 30 %, or at once if another mode leads, geyser 1 is more than 2 °C below its setpoint, or the EM link is down | default, and every fallback |
| **store** | **off** | on, taking all the solar | diversion has led for 60 s and geyser 1 is ≥ `store.aboveC` (58 °C), or geyser 1 is at its 65 °C limit with surplus. Coming from both connected, it also waits until demand fits geyser 2 alone (≤ 45 %) |
| **past** | **off** | on, the dimmer forces 100 % from the grid | geyser 2 hasn't cut out on its thermostat for 7 days, 13:00–22:00 |

**Leaving store:** geyser 1 needs heat (`need`, or below its setpoint), drops below 56 °C, the EM is
down, there's been no diversion for 5 min, or geyser 2 saturates (see the probe).

**Why store before geyser 1 goes to 65 °C:** geyser 1 is leaky (2026-11-15, wet insulation) and loses
heat fast. Geyser 2 feeds geyser 1, so solar stored in geyser 2 reaches the taps anyway. Raise
`store.aboveC` if geyser 1 is replaced.

**Probe (no geyser 2 sensor):** geyser 2 is opened for about 8 s and the EM grid step measured.

| Grid drop | Meaning | What happens |
|---|---|---|
| ≥ 0.7 × `g2Kw` | geyser 2 was drawing | in store, the surplus exceeds geyser 2, so both are connected; in past, heating continues |
| < 0.33 × `g2Kw` | geyser 2's thermostat has cut out | geyser 2 counts as **full for 2 h** and as **pasteurised** (its thermostat is at 65 °C); geyser 1 takes the solar |

Probes run when store saturates (at most every 5 min) and every 10 min during past. In past, the
probe only runs after geyser 2 has been on for 60 s.

**Pasteurisation:** geyser 1 comes first whenever it needs heat. The run is capped at 5 h a day. If
the thermostat never cuts out, the `g2past` fault is raised and the run retries the next day. The
last cut-out time is kept in KVS `g2c` `{p, f}`. With no history, the week starts now.

**Fallbacks:**

| Situation | Geyser 1 | Geyser 2 |
|---|---|---|
| Dimmer status older than 15 s, or script disabled | on | off |
| This script dead | on within 5 min (`toggle_after`) | off within 5 min (`toggle_after`) |
| After a power cut | on (power-on default) | off (power-on default) |

The script re-asserts both contactors every 60 s, and a watchdog schedule restarts it every 5 min.
Geyser 2 has a 5 min minimum off-time, which probes skip. Geyser 1 has a 5 min minimum on-time.

**Status endpoint** `http://192.168.1.24/script/1/status` returns
`{output, force, mode, g1, full, past, faults}`. The dimmer polls it for geyser 2's relay and for
`force`, and polls .25 directly for geyser 1's relay.

**Faults:** `boolean:200` / `text:200`, in `group:200` "House geyser 2".

| Code | Meaning |
|---|---|
| `house` | dimmer status silent for 60 s |
| `em` | no grid reading for 60 s |
| `g1` | commands to .25 failing |
| `kvs` | KVS write failing |
| `g2past` | pasteurisation found no cut-out |

**`enabled` is false until geyser 2 is confirmed full of water** (the element must never run dry) and
`g2Kw` is measured. While false, geyser 1 is held on and geyser 2 off.

Deploy: `node tools/deploy.js 192.168.1.24 g2-controller/g2-controller.js g2-controller`.
Tests: [g2-controller.test.js](g2-controller.test.js).
