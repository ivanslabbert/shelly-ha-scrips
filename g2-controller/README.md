# g2-controller

Decides when **house geyser 2** joins geyser 1 on the shared phase-angle regulator. It runs on geyser
2's own **Shelly 1 Mini Gen3** (.24), which drives the geyser 2 contactor (normally open: energised =
connected).

Every 4 s it reads the [house-diverter](../house-diverter/) status
(`http://192.168.1.23/script/1/status`: `src`, `u`, `tEst`, `sp`, `em`) and switches its local relay.

| | Rule |
|---|---|
| **Connect** | Diversion leads (`src: divert`) at `u` ≥ 95 % for 60 s, meaning more surplus than geyser 1 can take, **and** geyser 1's estimate is at or above its current setpoint. |
| **Disconnect** | `u` ≤ 30 % for 60 s. **Immediately** if another mode leads (temperature, G1 top-up, pasteurise, 65 °C maximum, idle), if geyser 1 is more than 2 °C below its setpoint, if the EM link is down (`em: false`), or if the dimmer status is older than 15 s. |
| **Protection** | Stays off at least 5 min before re-closing. |
| **Fail-safe** | Every ON is `Switch.Set {on: true, toggle_after: 300}`, re-asserted every 60 s, so the contactor drops within 5 min if this script dies. A watchdog schedule restarts the script every 5 min. Power-on default is off. |
| **Bumpless** | The dimmer polls this relay to know the connected kW (1.88 or 3.76). The EM asks for kW, so nothing needs rescaling when geyser 2 switches. |
| **Faults** | `boolean:200` / `text:200` (`house` = dimmer status silent for 60 s), in `group:200` "House geyser 2". |

`enabled` stays **false** until geyser 2 is wired. While it's false, the script polls and reports,
but holds the relay off. When wiring is done, also set `g2.enabled: true` in house-diverter, so the
dimmer polls the relay.

**Not here yet:** geyser 2's weekly 60 °C pasteurisation and the "geyser 2 alone" solar store. Both
need the planned geyser 1 contactor. Until then, geyser 2 heats from solar only, alongside geyser 1.

Deploy: `node tools/deploy.js 192.168.1.24 g2-controller/g2-controller.js g2-controller`.
Tests: [g2-controller.test.js](g2-controller.test.js).
