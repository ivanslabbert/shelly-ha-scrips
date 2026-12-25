# g1-boot

The start-up guard for **geyser 1's contactor relay** (.25, Shelly 1 Gen3).

The regulator's 20 A circuit must never carry more than 18 A, so only one 3 kW geyser may be connected
at a time. The contactors have no auxiliary contacts, so there is no hardware interlock.

**The problem it solves:** with `initial_state: on`, a reboot of .25 (firmware update, crash) switched
geyser 1 on 8 s after boot, whatever geyser 2 was doing. Measured 2026-12-25. Both geysers could then
be connected for up to about 10 s, until .24 opened geyser 2. `power_restore_delay` doesn't apply to
software reboots, so it doesn't help.

**The fix:**
- .25 powers up **off** (`initial_state: off`), so a reboot can never close geyser 1 next to geyser 2.
- This script, run on startup, decides who switches geyser 1 back on:

| At boot | Action |
|---|---|
| Anyone commands the relay (normally .24) | stand down |
| .24's g2-controller status answers | stand down: .24 is in charge and re-sends its command on the next tick after it sees the read-back disagree |
| .24's script silent for 150 s (longer than geyser 2's 120 s `toggle_after`), and .24's relay off or unreachable | **geyser 1 on**, so it heats under the dimmer if the rest of the system is dead |
| .24's relay on without its script (e.g. switched in the app) | geyser 1 stays off; keeps checking |

After acting or standing down, the script stops itself. It runs again at the next boot.

The other geyser 1 fail-safe is unchanged: every OFF from .24 carries `toggle_after: 300`, so geyser 1
comes back on if .24 dies while geyser 1 is off.

## Install on .25

```sh
node tools/deploy.js 192.168.1.25 g1-boot/g1-boot.js g1-boot
curl -s http://192.168.1.25/rpc/Switch.SetConfig -d '{"id":0,"config":{"initial_state":"off"}}'
```

`deploy.js` enables **Run on startup**.

Tests: [g1-boot.test.js](g1-boot.test.js).
