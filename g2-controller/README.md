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
| Geyser 1 | .25 over HTTP (NO) | Every OFF carries `toggle_after: 300`, re-asserted every 60 s. Power-on default **off**; [g1-boot](../g1-boot/) on .25 switches it on after a boot only if this script is dead. A read-back that disagrees with the last command is corrected on the next tick. |

## Heating scenarios

Terms:
- `g1_min` is the dimmer's scheduled minimum (`sp`): 10 °C 22:00–04:00, 50 °C 04:00–10:00 and
  20:00–22:00, 55 °C 10:00–20:00.
- `g1_max` is 65 °C and `g2_max` is 68 °C.

| Mode | Connected | When |
|---|---|---|
| **min** (1) | geyser 1; the dimmer's P controller holds it at `g1_min` | geyser 1 below `g1_min` (dimmer `need`). Held until `g1_min` + 1 °C, so the contactor doesn't chatter around the setpoint. |
| **div** (2) | geyser 1; the EM's PI targets zero export | surplus, and `g1_min` ≤ geyser 1 < `g1_min` + 5 |
| **stag** (3) | the selected geyser | surplus, and staggered mode is on (see below) |
| **idle** (4) | nothing | no surplus: both contactors open (contactor saver) |
| **past** | geyser 2, forced to 100 % by the dimmer | geyser 2 hasn't reached 60 °C for 7 days, 13:00–22:00 |
| **norm** | geyser 1 | fallback: boot (until surplus is known), dimmer silent, or `enabled: false` |

Priority runs top to bottom: min, then past, then idle/div/stag.

**Surplus:**
- The dimmer publishes `want`, the kW the EM's PI asks for. It is visible even with both contactors
  open.
- Surplus is on once `want` ≥ 0.01 kW for 10 s. That means any diversion: `want` is exactly 0 while
  the grid imports.
- Surplus is off after 2 min without, so passing clouds don't cycle the contactors.
- Surplus needs the EM link (`em`).

**Staggered mode:**
- Turns on when geyser 1 ≥ `g1_min` + 5 °C and off when it falls below `g1_min` + 3 °C.
- It starts with the cooler geyser.
- The selected geyser heats until it is more than 5 °C above the other, or reaches its max. Then the
  other geyser takes over.
- A geyser that reached its max is eligible again 2 °C below it. With both at max, nothing is
  connected.
- Geyser 2 without a sensor (`tG2` null) counts as full and is never used.

**Contactor saver:** a geyser that shouldn't heat has its contactor open. That covers no surplus,
setpoint or max reached, and the stagger on the other geyser. Geyser 1 is also open overnight unless
it falls below 10 °C. Its OFF still self-expires, so if this script dies geyser 1 returns to the
dimmer's control.

**Minimum off time:** geyser 2 stays off at least 60 s before it closes again.

## Break-before-make interlock

Every changeover is break-before-make, with at least 2 s between the two contactors. In practice the
read-back makes it 4–8 s.

- **Closing geyser 2:** geyser 1 is sent OFF first. Geyser 2 closes only once .25 has been **read
  back** as off, in a later poll than the acknowledged OFF.
- **Keeping geyser 2 on:** needs a fresh "geyser 1 is off" reading (≤ 10 s old) and an acknowledged
  OFF re-assert within 120 s. Otherwise geyser 2 opens. So it always opens before geyser 1's OFF can
  expire (at least 180 s left).
- **Geyser 1 seen on while geyser 2 is on** (for example switched in the app): geyser 2 opens at
  once and the `g1` fault shows for 10 min.
- **Closing geyser 1:** only in the tick after geyser 2's relay reads off.
- **Script dead:** geyser 2's ON lapses within 120 s; geyser 1's OFF lapses no earlier than 240 s
  after its last re-assert.
- **No lockout:** if geyser 2 hasn't closed within 30 s of being asked, geyser 2 is left out for
  10 min and geyser 1 takes the solar.

## Pasteurisation

- **Geyser 2** (this script):
  - Any reading ≥ 60 °C restarts the week, whether from solar or grid.
  - Grid pasteurisation runs only if 7 days pass without one: 13:00–22:00, geyser 2 alone at 100 %.
  - Geyser 1's minimum comes first.
  - If geyser 2 doesn't reach 60 °C within 5 h, the `g2past` fault is raised and it retries the next
    day.
- **Geyser 1** (the dimmer): the same rule on geyser 1's sensor. It runs as `need`, which puts .24
  in min mode.
- **Storage:** each date is kept in the device's **KVS**: `g2c` `{p, f}` here, `hdiv.p` on the
  dimmer.
  - KVS is non-volatile and survives power cycles, firmware updates and script re-deploys.
  - The date is written as soon as 60 °C is reached, then at most hourly while it stays above.
  - Unknown history (empty KVS) starts the week from now.

## Status and faults

**Status endpoint** `http://192.168.1.24/script/1/status` returns
`{output, force, mode, stag, sel, surplus, g1, past, faults}`. The dimmer polls it for geyser 2's
relay and for `force`.

**Faults:** `boolean:200` / `text:200`, in `group:200` "House geyser 2".

| Code | Meaning |
|---|---|
| `house` | dimmer status silent for 60 s |
| `g1` | .25 not answering, or an interlock clash |
| `kvs` | KVS write failing (retried every minute) |
| `g2past` | geyser 2 didn't reach 60 °C during pasteurisation |

**No hardware interlock:** the contactors have no auxiliary contacts, so the software interlock above
is the only protection against both being closed together. The dimmer's 18 A current cap is the
backstop.

**Reboots:** both relays power up off, so a reboot of either device can't connect both.
- Until 2026-12-25, .25 powered up ON. A reboot (firmware update or crash) while geyser 2 heated could
  connect both for up to about 10 s.
- Now .25 powers up off, and [g1-boot](../g1-boot/) decides who switches geyser 1 back on.
- What's left is manual switching in the Shelly app. The interlock opens geyser 2 within a tick.

**Plumbing:** geyser 2 feeds geyser 1 (series), so geyser 2 is a pre-heater. Its 68 °C maximum
doesn't reach the taps directly, but its weekly pasteurisation matters: a pre-heat tank sits in the
legionella growth range.

Deploy: `node tools/deploy.js 192.168.1.24 g2-controller/g2-controller.js g2-controller`.
Tests: [g2-controller.test.js](g2-controller.test.js). Every changeover is checked for overlap and
for the ≥ 2 s gap.
