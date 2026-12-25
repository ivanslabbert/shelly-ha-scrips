# shelly-ha-scrips

A collection of [Shelly Gen2+](https://shelly-api-docs.shelly.cloud/gen2/) device scripts.

Scripts run on the device's embedded **mJS** engine (a restricted ES5.1 subset) — see [Conventions](#conventions) before writing code.

## Layout

One folder per script, named for the script. Each folder is self-contained:

```
<script-name>/
  README.md          # what it does, config, install, behaviour
  <script-name>.js   # the script source (deployed to the device)
```

| Script | Description |
|--------|-------------|
| [pid-controller](pid-controller/) | Generic PID control loop for a Shelly output. |
| [solar-diverter](solar-diverter/) | Ready-to-run PID solar-surplus diverter (Shelly EM Gen3). |
| [geyser-controller](geyser-controller/) | Solar-surplus geyser on/off control (Shelly 1 Mini Gen 3 + remote EM Gen3). |
| [em-diverter](em-diverter/) | Solar-diversion PI on the EM Gen3: holds grid at 0 kW by sending wanted kW to the house diverter. |
| [house-diverter](house-diverter/) | Geyser temperature control, selector and regulator output on a 0-10V dimmer driving a phase-angle regulator. |
| [g1-boot](g1-boot/) | Start-up guard on geyser 1's contactor relay: powers up off; switches geyser 1 on after a boot only if the staging brain on .24 is dead. |
| [g2-controller](g2-controller/) | House geyser staging: one 3 kW geyser at a time on the regulator (18 A circuit limit), break-before-make; minimum / solar / staggered scenarios, contactor saver, weekly pasteurisation for geyser 2. |

## The installation

| IP | Device | Script | Role |
|---|---|---|---|
| .21 | EM Gen3 | em-diverter | Grid CT `em1:0`; **solar-diversion PI**, sends wanted kW to the dimmer every 2 s |
| .22 | 1 Mini Gen3 | geyser-controller | Flat geyser 3 kW on/off, blind; solar only (**takes surplus first**), one afternoon top-up if short, never at night |
| .23 | Dimmer 0/1-10V PM Gen3 | house-diverter | Temperature P controller, `max()` selector, 65 °C limit, curve → 0-10 V → regulator for house geysers 1+2; DS18B20 on geyser 1 outlet |
| .24 | 1 Mini Gen3 | g2-controller | Geyser 2 contactor, and the staging brain for both contactors (one at a time, interlocked) |
| .25 | 1 Gen3 | g1-boot | Geyser 1 contactor (NO contacts; `initial_state: off`, input detached); switched by .24, every OFF with `toggle_after: 300`; g1-boot switches it on after a boot only if .24's script is dead |

Surplus priority works like this: the house diverter publishes how much it's diverting (`/script/1/status`).
The flat controller counts that as available surplus, switches on first, and the house PID backs off.
Each device reports faults on virtual components, so they show in the Shelly app, and each watches the
other: the flat raises `house`, and the dimmer raises `flat`.

## Conventions

The Shelly scripting engine is **mJS**, not full JavaScript. When writing scripts:

- Use `let` only — there is **no** `var`, and `const` is not supported.
- No `class` / `new` — build prototypes with `Object.create(proto)`.
- No closures: nested functions can't capture an enclosing function's locals (they can reference globals). Keep state in a global object.
- No arrow functions, template literals, or `Array.prototype` helpers (`map`, `forEach`, …). Use plain `for` loops and `+` string concatenation.
- `JSON.parse` / `JSON.stringify` are available; `print(...)` logs to the device console.
- Keep heap usage small — only a few KB per script. Avoid building large strings/arrays.
- Up to **3 scripts** can run concurrently on a device.
- Put tunables in a `CONFIG` object at the top of each script so the rest of the file rarely needs editing.

### Common APIs

- `Shelly.call(method, params, callback)` — invoke any RPC method (incl. `HTTP.GET/POST`).
- `Shelly.addStatusHandler(cb)` / `Shelly.addEventHandler(cb)` — react to component changes / events.
- `Shelly.getComponentStatus(key)` / `Shelly.getComponentConfig(key)` — synchronous reads, e.g. `"switch:0"`.
- `Timer.set(ms, repeat, cb)` / `Timer.clear(handle)` — scheduling.
- `HTTPServer.registerEndpoint(name, cb)` — expose an HTTP endpoint on the device.
- `MQTT.publish/subscribe/isConnected`.

## Deploying a script

The easy way lints the script for mJS limits (no hoisting, no ES6), strips the comments, uploads it in
1024-byte chunks, enables *Run on startup* and starts it:

```sh
node tools/deploy.js <device-ip> <folder>/<script>.js <name>
node tools/strip.js <folder>/<script>.js     # just build dist/<script>.min.js
```

Scripts can also be pasted into the device web UI (**Settings → Scripts**) or pushed over RPC:

```sh
# Create a slot (returns an id), upload code, enable on boot, and start.
curl -s "http://<device-ip>/rpc/Script.Create" -d '{"name":"pid-controller"}'
curl -s "http://<device-ip>/rpc/Script.PutCode" \
  -d "$(jq -n --arg c "$(cat pid-controller/pid-controller.js)" '{id:1,code:$c}')"
curl -s "http://<device-ip>/rpc/Script.SetConfig" -d '{"id":1,"config":{"enable":true}}'
curl -s "http://<device-ip>/rpc/Script.Start" -d '{"id":1}'
```

Large files must be uploaded in chunks via repeated `Script.PutCode` calls (`append: true`).

## Testing

Script logic is unit-tested in Node (≥18) using the built-in test runner — no dependencies:

```sh
npm test            # or: node --test
```

Device scripts stay pure mJS. A small harness (e.g. [pid-controller/harness.js](pid-controller/harness.js))
loads a script with mocked `Shelly` / `Timer` / `print` globals so its internal
functions can be driven and asserted against. Test files are named `*.test.js`.
