# em-diverter

The **solar-diversion PI loop**, running on the **Shelly EM Gen3** (.21), next to the grid meter. It
holds grid power at 0 kW by telling the [house-diverter](../house-diverter/) on the 0-10V dimmer
(.23) how many **kW** to divert into the house geysers.

```
every 2 s:  em1:0 (local, unsmoothed) -> PI -> wanted kW
            GET http://192.168.1.23/script/1/div?kw=<kW>
            <- {"applied": <kW actually applied>, "max": <kW deliverable within 18 A>}
```

| | |
|---|---|
| PI | `kp` 0.2 kW/kW, `ki` 0.04 kW/kW/s. Output 0 to `max`, with clamping anti-windup at both ends. |
| Units | **kW**, not %. The dimmer converts kW to a percentage of whatever is connected (3.2 kW, or 6.35 kW if both are on), so the loop gain is the same either way and needs no retuning. `max` is the deliverable kW after the dimmer's 18 A current cap (about 2.6 kW with both), so the integral can't wind up against it. Closed-loop tests at both loads use the real whole-step brightness: settles in about 1 min, ripple ±50 W (one element) and ±110 W (both). |
| Tracking | Back-calculation towards the dimmer's **applied** kW, but only when that figure is clearly outside the last two commands. The reply describes the dimmer's last tick, which used an older command. **Below both:** the dimmer is limiting (65 °C maximum), so the integral comes down and there's no windup. **Above both:** the dimmer's temperature controller leads, so the integral follows up and the handover is bumpless. |
| Dimmer silent | After 3 missed replies, the output goes to 0 and the integral resets. It keeps sending every tick, and the dimmer treats a silent EM as "no diversion". |
| Faults | `boolean:200` Solar diverter fault; `text:200` `OK`, `link` (dimmer not answering for 60 s) or `meter` (no `em1:0`); `number:200` wanted diversion kW; all in `group:200`. |
| Limits | 1 timer; at most 2 RPC calls in flight (dimmer GET, plus one virtual-component write). About 3 KB of script memory. |

Deploy: `node tools/deploy.js 192.168.1.21 em-diverter/em-diverter.js em-diverter` (script id 2),
plus a watchdog schedule `0 */5 * * * *` → `Script.Start {"id":2}`. The old `Soler Diverter PID`
(id 1) stays disabled.

Tests: [em-diverter.test.js](em-diverter.test.js) uses [harness.js](harness.js). It covers the PI,
clamping, both tracking directions, a silent dimmer, a missing meter, faults, and RPC limits. It also
runs **closed-loop tests** that wire this harness to the real house-diverter harness through a simple
grid model: surplus is soaked up to about 0 kW, the 65 °C limit doesn't wind the EM up, and the
diversion falls away when the sun goes.
