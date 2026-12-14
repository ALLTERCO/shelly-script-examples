# Transparent RS485 to MQTT bridge

Turns a Shelly Pro with the **Pro Modbus RS485 Add-on** into a transparent
two-way bridge between an RS485 line and MQTT.

Most RS485 examples speak one protocol. This one speaks none on purpose. It
carries bytes, and whatever consumes the topic decides what they mean - which
is what you want for a meter, a thermostat or a controller whose frame layout
is not Modbus, or is not published at all.

## What it does

- Frames the line by silence, the same idea as the Modbus RTU inter-frame gap
  but with none of the PDU rules.
- Publishes every frame as base64 on `shelly485/<id>/rx`.
- Transmits anything published to `shelly485/<id>/tx`.
- Announces itself over Home Assistant MQTT discovery, so the bridge and its
  diagnostics appear with no YAML at all.
- Also exposes HTTP endpoints, so it is two-way even with no broker.

## Hardware

| Add-on | Field device |
|---|---|
| A | A (D+) |
| B | B (D-) |
| GND | GND or cable shield |

The add-on drives the transceiver direction itself. There is no half duplex or
driver-enable setting to get wrong.

Compatible with the Pro devices that take the add-on - Pro 1, Pro 2,
Pro EM-50, Pro 3EM-120, Pro 3EM-400 - on firmware 2.0.0 or newer.

## Setup

The add-on has to be enabled and the port put into script mode first. Both
steps need a reboot.

```bash
curl -X POST http://<ip>/rpc -H 'Content-Type: application/json' \
  -d '{"id":1,"method":"Sys.SetConfig","params":{"config":{"device":{"addon_type":"rs485"}}}}'
curl http://<ip>/rpc/Shelly.Reboot
```

```bash
curl -X POST http://<ip>/rpc -H 'Content-Type: application/json' \
  -d '{"id":1,"method":"Serial.SetConfig","params":{"id":100,"config":{"mode":"js_uart","serial":{"baud":9600,"format":"8N1"}}}}'
curl http://<ip>/rpc/Shelly.Reboot
```

Then upload the script and start it. Baud and format come from `serial:100`,
so `Serial.SetConfig` stays the single place they are configured.

> **The component is `serial:100`, but the script handle is `UART.get(0)`.**
> `UART.get(100)` throws `No such JsUart id`.

## Topics

| Topic | Direction | Payload |
|---|---|---|
| `shelly485/<id>/rx` | from the bridge | one received frame, base64 |
| `shelly485/<id>/tx` | to the bridge | frame to transmit, base64 |
| `shelly485/<id>/tx_hex` | to the bridge | same, hex, for hand-typed frames |
| `shelly485/<id>/status` | from the bridge, retained | counters as JSON |

HTTP, with `<n>` the script id:

```
http://<ip>/script/<n>/tx?b64=AQMAAAACxAs=
http://<ip>/script/<n>/tx?hex=01030000
http://<ip>/script/<n>/status
```

## Decoding a packet in Home Assistant

A frame becomes a list of bytes in one filter:

```jinja
{{ value | base64_decode(encoding=None) | list }}
```
```
[1, 3, 0, 0, 0, 2, 196, 11]
```

So a value out of a specific packet is an ordinary MQTT sensor. Check that the
frame is the one you want, and keep the previous reading when it is not:

```yaml
mqtt:
  sensor:
    - name: "Boiler temperature"
      state_topic: "shelly485/shellypro2-aabbccddeeff/rx"
      unit_of_measurement: "°C"
      value_template: >-
        {% set p = value | base64_decode(encoding=None) %}
        {% if p | length == 9 and p[0] == 1 and p[1] == 3 %}
          {{ (p[3] * 256 + p[4]) / 10 }}
        {% else %}
          {{ this.state }}
        {% endif %}
```

Sending is a `rest_command`:

```yaml
rest_command:
  rs485_send_b64:
    url: "http://<ip>/script/1/tx?b64={{ b64 }}"
    method: GET
```

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `uartId` | `0` | script handle index, not the component id |
| `serialId` | `100` | serial component read for baud and format |
| `gapMs` | `20` | line silence that closes a frame |
| `maxFrame` | `256` | emergency flush, also the transmit buffer size |
| `topicBase` | `shelly485` | topic root |
| `txQueueMax` | `16` | frames queued before new ones are dropped |
| `primeHex` | `ff` | byte sent once at startup, see below |
| `discovery` | `true` | publish Home Assistant discovery |

## Two things worth knowing

**The receiver stays off until the port has transmitted once.** Before the
first `send()` carrying real bytes, not one byte is ever received; immediately
after it, every byte is. Neither `send('')`, `write('')`, a repeated
`configure()` nor re-registering `recv()` wakes it - only bytes on the wire do.
The script therefore primes itself with a single `0xFF`, the gentlest byte
there is, since on an idle-high line only its start bit moves the pair. Set
`primeHex` to `''` on a bus where even one stray byte matters.

**Base64, not hex, is the wire format.** A per-byte loop in this engine costs
roughly 12-16 ms *per byte*: converting a 64 byte frame to hex takes about
790 ms and back about 1000 ms, long enough to block the script and lose the
frames queued behind it. `btoa` and `atob` are native and cost under 2.5 ms
for a full 256 byte frame. Hex survives only on the hand-typed paths.

| | 8 B | 64 B | 256 B |
|---|---|---|---|
| hex encode | 103 ms | 790 ms | ~3.2 s |
| hex decode | 129 ms | 1006 ms | ~4.8 s |
| `btoa` | 0.7 ms | 0.8 ms | 1.3 ms |

## Verified

On a Shelly Pro 2 (`SPSW-202XE12UL`, firmware 2.0.3) with the Pro Modbus
RS485 Add-on against a USB-RS485 adapter at 9600 8N1: all 256 byte values
byte for byte in both directions, 5 runs each way; frames of 4 to 16 bytes
including an all-zero frame framed correctly, and two bursts closer than
`gapMs` correctly merged into one; 50 frames at 5 per second with no loss and
order preserved.
