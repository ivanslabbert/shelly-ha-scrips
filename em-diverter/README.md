# em-diverter

The **solar-diversion PI loop**, running on the **Shelly EM Gen3** (.21), next to the grid meter. It
holds grid power at 0 kW by telling the [house-diverter](../house-diverter/) on the 0-10V dimmer
(.23) how many **kW** to divert into the house geysers.

```
every 1 s:  em1:0 (local, refreshed every 1 s) -> PI -> wanted kW
            GET http://192.168.1.23/script/1/div?kw=<kW>
            <- {"applied": <kW actually applied>, "max": <kW deliverable within 18 A>}
```

| | |
|---|---|
| PI | `kp` 0.3 kW/kW, `ki` 0.2 kW/kW/s, every 1 s. **While importing** it cuts back harder: `kpImport` 0.4, `kiImport` 0.3, because import costs more than export earns. Output 0 to `max`, with clamping anti-windup at both ends. See [Tuning](#tuning-2026-12-26). |
| Setpoint | `spKw` −0.05: aim for **50 W export**. The grid swings about ±150 W every ~2.5 s whatever the diverter does. It persisted with the loop frozen, so it's probably the inverter or an appliance, and it's too fast to cancel. Export earns nothing and import costs: measured on 2026-12-27, the swing alone causes ~55 W average import at a 0 W target, and ~30 W at −50 W, for 50 W less diverted. The faster cut-back adds about another 20 W of export bias under this swing. |
| Units | **kW**, not %. The dimmer converts kW to a percentage of whatever is connected (3.2 kW, or 6.35 kW if both are on), so the loop gain is the same either way and needs no retuning. `max` is the deliverable kW after the dimmer's 18 A current cap (about 2.6 kW with both), so the integral can't wind up against it. Closed-loop tests at both loads use the real whole-step brightness. |
| Tracking | Back-calculation towards the dimmer's **applied** kW, but only when that figure is clearly outside the last two commands. Since the dimmer applies on arrival, the reply describes the command just sent; the window still covers the one before. **Below both:** the dimmer is limiting (65 °C maximum, or nothing connected). The output then settles near the actual surplus, not the maximum, so it's ready to resume at about the right level. With the old low `ki` it decayed to almost 0. **Above both:** the dimmer's temperature controller leads, so the integral follows up and the handover is bumpless. |
| Dimmer silent | After 6 missed replies (6 s), the output goes to 0 and the integral resets. It keeps sending every tick, and the dimmer treats a silent EM as "no diversion". |
| Faults | `boolean:200` Solar diverter fault; `text:200` `OK`, `link` (dimmer not answering for 60 s) or `meter` (no `em1:0`); `number:200` wanted diversion kW (at most every 5 s); all in `group:200`. |
| Limits | 1 timer; at most 2 RPC calls in flight (dimmer GET, plus one virtual-component write). About 3 KB of script memory. |

Deploy: `node tools/deploy.js 192.168.1.21 em-diverter/em-diverter.js em-diverter` (script id 2),
plus a watchdog schedule `0 */5 * * * *` → `Script.Start {"id":2}`. The old `Soler Diverter PID`
(id 1) stays disabled.

## Tuning (2026-12-26)

**Method:**
- On a partly cloudy morning, the grid, the light brightness and the controller were recorded at
  4 Hz for 5 minutes.
- A brightness change shows on the meter within 0.5–1 s, so the loop's dead time was almost all
  software:
  - the 2 s PI tick
  - up to 2 s waiting for the dimmer's tick
  - the 0.5 s light transition
  - the meter's 1 s average
- The recorded surplus was replayed through a loop model. With the old settings it predicted
  166 W of avoidable export and 81 W of avoidable import on average; the recording showed 164 W and
  99 W.

**Results on the recorded clouds:**

| | Avoidable export / import | Step settles in |
|---|---|---|
| Old: `kp` 0.2, `ki` 0.04, 2 s | 166 / 81 W | ~67 s |
| Retune only: `kp` 0.2, `ki` 0.15 | 55 / 53 W | ~14 s |
| **Now:** `kp` 0.3, `ki` 0.2, 1 s PI tick, dimmer applies on arrival (transition stays 0.5 s, the firmware minimum) | 44 / 38 W | ~12 s |

**Live check (11:15–11:25, geyser 2 connected, surplus swinging −2.5 to +3.5 kW at ~210 W/s):**

| | Avoidable export / import |
|---|---|
| Measured with the new loop | 94 / 102 W |
| Model, new settings | 84 / 91 W |
| Model, old settings on the same clouds | 224 / 188 W |

The new loop roughly halves the avoidable export and import, and the measurement agrees with the model.

**Faster cut-back (added the same day):**
- **The loop was already symmetric.** The code has no rate limit, and the integral can't build up beyond the element's kW. The regulator also follows a brightness decrease at least as fast as an increase.
- **Most import is unavoidable.** In the 09:49 and 11:15 recordings, 93 % and 87 % of the imported energy came while the diverter was already at 0. That is house load above PV, and no controller can cut it.
- **Cutting back harder trims the rest.** Higher gains apply only while importing.

Simulated on the recorded clouds:

| | Now, symmetric | Faster cut-back (0.4 / 0.3 importing) |
|---|---|---|
| 1 kW import step settles in | ~13 s | ~8 s |
| 1 kW export step settles in | ~13 s | ~13 s |
| Avoidable export / import, 11:15 | 84 / 91 W | 89 / 67 W |
| Avoidable export / import, 09:49 | 61 / 37 W | 63 / 28 W |

**Live test (17:32–17:43, geyser 2, simulated surplus):**
- **Method:** with PV too low for a natural test, the setpoint `spKw` was set to +2.6 kW (a simulated surplus) and stepped between 2.6 and 1.6 kW every 30 s. Lowering it acts like PV falling or load rising, so the loop has to cut back; raising it, the loop has to take up surplus.
- **Runs:** three cycles with the old gains, and six with the new ones, in two blocks either side of the old ones. Two steps disturbed by a house load were left out.
- **Results:** time until the error stays within 0.1 kW, and excess energy per 1 kW step:

| | Cut-back | Take-up |
|---|---|---|
| Old gains (symmetric 0.3 / 0.2) | 13.5 s, 1.3 Wh | 13.3 s, 1.3 Wh |
| New gains (0.4 / 0.3 importing) | **8.3 s, 0.9 Wh** | 12.0 s, 1.3 Wh |
| Model, new gains | 7.8 s, 1.0 Wh | 12.7 s, 1.5 Wh |

- **Findings:**
  - The old loop was symmetric.
  - The new one cuts back about 5 s sooner.
  - Overshoot stayed ≤ 64 W.

**Stability:**
- Stable at the measured curve gain (about 0.87) and at 1.0 after recalibration.
- If the gain were 50 % high and the loop 1 s slower, it would wobble by about 200 W. The symmetric settings don't.

**Robustness:** the current settings stay non-oscillatory (overshoot ≤ 80 W) with the curve's gain
50 % off plus 1 s of extra delay. Higher gains save only 10–15 W more and oscillate in that case.

Tests: [em-diverter.test.js](em-diverter.test.js) uses [harness.js](harness.js). It covers the PI,
clamping, both tracking directions, a silent dimmer, a missing meter, faults, and RPC limits. It also
runs **closed-loop tests** that wire this harness to the real house-diverter harness through a simple
grid model: surplus is soaked up to about 0 kW, the 65 °C limit doesn't wind the EM up, and the
diversion falls away when the sun goes.
