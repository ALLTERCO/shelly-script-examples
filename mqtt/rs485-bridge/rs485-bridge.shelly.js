/**
 * @title Transparent RS485 to MQTT bridge
 * @description Turns a Shelly Pro with the Pro Modbus RS485 Add-on into a
 *   transparent two-way bridge between an RS485 line and MQTT. The device
 *   never interprets the bus: it frames by line silence and forwards raw
 *   bytes as base64, so any protocol can be decoded on the receiving side.
 *   Announces itself over Home Assistant MQTT discovery and also accepts
 *   frames over plain HTTP, so it works with no broker at all. (Requires
 *   firmware version: 2.0 or newer and Pro Modbus RS485 Add-on hardware)
 * @status production
 * @link https://github.com/ALLTERCO/shelly-script-examples/blob/main/mqtt/rs485-bridge/rs485-bridge.shelly.js
 */

/**
 * Transparent RS485 to MQTT bridge
 *
 * Most RS485 examples speak one protocol. This one speaks none on purpose.
 * It carries bytes, and whatever consumes the topic decides what they mean,
 * which is what you want for a meter, a thermostat or a controller whose
 * frame layout is not Modbus or is not published at all.
 *
 * Hardware Connection:
 * - Add-on A  -> field device A (D+)
 * - Add-on B  -> field device B (D-)
 * - Add-on GND -> field device GND or cable shield
 * The add-on drives the transceiver direction itself; there is no half
 * duplex or driver-enable setting to get wrong.
 *
 * Required device setup, once, before this script will run:
 *   Sys.SetConfig    {"config":{"device":{"addon_type":"rs485"}}}   then reboot
 *   Serial.SetConfig {"id":100,"config":{"mode":"js_uart",
 *                     "serial":{"baud":9600,"format":"8N1"}}}       then reboot
 *
 * Note the id asymmetry: the component is serial:100, but the script handle
 * is UART.get(0). UART.get(100) throws 'No such JsUart id'. The script reads
 * baud and format from serial:100 so Serial.SetConfig stays the single place
 * they are configured.
 *
 * Protocol:
 * - Framing: none of its own. A frame is whatever arrives between two gaps
 *   of CONFIG.gapMs of line silence, capped at CONFIG.maxFrame bytes. That is
 *   the same idea as the Modbus RTU inter-frame gap, without the PDU rules.
 * - Wire format: base64, both directions.
 *
 * MQTT topics, with <id> the device id:
 *   shelly485/<id>/rx       published, one message per received frame, base64
 *   shelly485/<id>/tx       subscribed, frame to transmit, base64
 *   shelly485/<id>/tx_hex   subscribed, same but hex, for hand-typed frames
 *   shelly485/<id>/status   published retained, counters as JSON
 *
 * HTTP endpoints, usable with no broker configured:
 *   http://<ip>/script/<n>/tx?b64=AQMAAAACxAs=
 *   http://<ip>/script/<n>/tx?hex=01030000
 *   http://<ip>/script/<n>/status
 *
 * Why base64 and not hex: a per-byte loop in this engine costs roughly
 * 12-16 ms PER BYTE. Converting a 64 byte frame to hex takes about 790 ms and
 * back about 1000 ms, long enough to block the script and lose the frames
 * arriving behind it. btoa and atob are native and cost under 2.5 ms for a
 * full 256 byte frame. Hex is kept only on the hand-typed paths. In Home
 * Assistant a frame becomes a list of bytes directly:
 *   {{ value | base64_decode(encoding=None) | list }}  ->  [1, 3, 0, 0, 2]
 *
 * @see https://shelly-api-docs.shelly.cloud/gen2/Addons/ShellyRs485Addon/
 * @see https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Serial/
 */

// ============================================================================
// CONFIGURATION
// ============================================================================

let CONFIG = {
  uartId: 0,          // script handle index, NOT the serial:<id> component id
  serialId: 100,      // serial component id, read for baud and format
  gapMs: 20,          // line silence that closes a frame
  maxFrame: 256,      // also the transmit buffer size of this add-on
  topicBase: 'shelly485',
  txQueueMax: 16,
  primeHex: 'ff',     // see onPrime(); '' disables it
  discovery: true,    // announce to Home Assistant over the broker
  discoveryPrefix: 'homeassistant',
};

// ============================================================================
// STATE
// ============================================================================

let INFO = Shelly.getDeviceInfo();
let TOPIC = CONFIG.topicBase + '/' + INFO.id;
let T_RX = TOPIC + '/rx';
let T_TX = TOPIC + '/tx';
let T_TX_HEX = TOPIC + '/tx_hex';
let T_STATUS = TOPIC + '/status';

let state = {
  uart: null,
  baud: 9600,
  format: '8N1',
  buf: '',
  seen: 0,
  queue: [],
  rxFrames: 0,
  rxBytes: 0,
  txFrames: 0,
  txBytes: 0,
  txDropped: 0,
  announced: false,
  err: null,
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function nibble(ch) {
  if (ch >= 48 && ch <= 57) return ch - 48;
  if (ch >= 97 && ch <= 102) return ch - 87;
  if (ch >= 65 && ch <= 70) return ch - 55;
  return -1;
}

/**
 * Hex to bytes, for the hand-typed paths only. Never call this per received
 * frame. Always String.fromCharCode and never chr(): chr(0) returns an empty
 * string and silently drops every zero byte from the frame.
 */
function fromHex(hex) {
  let out = '';
  let i = 0;
  while (i + 1 < hex.length) {
    let hi = nibble(hex.at(i));
    if (hi < 0) {
      i = i + 1;
      continue;
    }
    let lo = nibble(hex.at(i + 1));
    if (lo < 0) {
      i = i + 1;
      continue;
    }
    out = out + String.fromCharCode(hi * 16 + lo);
    i = i + 2;
  }
  return out;
}

/**
 * Whether the mqtt component exists at all. MQTT.subscribe throws outright
 * when it is disabled, and MQTT.isConnected cannot tell that apart from a
 * link that is merely down, so the two questions are kept separate: this one
 * gates subscribing, isMqttUsable gates publishing.
 */
function isMqttEnabled() {
  let cfg = Shelly.getComponentConfig('mqtt');
  return cfg !== null && cfg.enable === true;
}

function isMqttUsable() {
  return isMqttEnabled() && MQTT.isConnected();
}

function queryValue(query, key) {
  if (query === undefined || query === null) return null;
  let prefix = key + '=';
  if (query.slice(0, prefix.length) !== prefix) return null;
  return query.slice(prefix.length);
}

function snapshot() {
  return JSON.stringify({
    id: INFO.id,
    baud: state.baud,
    format: state.format,
    gap_ms: CONFIG.gapMs,
    mqtt: isMqttUsable(),
    rx_frames: state.rxFrames,
    rx_bytes: state.rxBytes,
    tx_frames: state.txFrames,
    tx_bytes: state.txBytes,
    tx_dropped: state.txDropped,
    err: state.err,
  });
}

// ============================================================================
// MAIN LOGIC
// ============================================================================

function flushFrame() {
  state.seen = 0;
  if (state.buf.length === 0) return;
  let frame = state.buf;
  state.buf = '';
  state.rxFrames = state.rxFrames + 1;
  state.rxBytes = state.rxBytes + frame.length;
  let payload = btoa(frame);
  if (isMqttUsable()) {
    try {
      MQTT.publish(T_RX, payload, 0, false);
    } catch (e) {
      state.err = 'pub:' + JSON.stringify(e);
    }
  }
  // Lets device-local automations react with no broker involved.
  Shelly.emitEvent('rs485_rx', { b64: payload, len: frame.length });
}

/**
 * send() returns a PARTIAL count on this add-on - a 512 byte string answers
 * 256, the transmit buffer size - so advance inside the frame rather than
 * assume a non-zero return means the whole frame went out.
 */
function pumpQueue() {
  while (state.queue.length > 0) {
    let sent = state.uart.send(state.queue[0]);
    if (sent === 0) {
      Timer.set(10, false, pumpQueue);
      return;
    }
    state.txBytes = state.txBytes + sent;
    if (sent >= state.queue[0].length) {
      state.txFrames = state.txFrames + 1;
      state.queue.splice(0, 1);
    } else {
      state.queue[0] = state.queue[0].slice(sent);
      Timer.set(10, false, pumpQueue);
      return;
    }
  }
}

function enqueue(bytes) {
  if (typeof bytes !== 'string' || bytes.length === 0) return 0;
  if (state.queue.length >= CONFIG.txQueueMax) {
    state.txDropped = state.txDropped + 1;
    return 0;
  }
  state.queue.push(bytes);
  pumpQueue();
  return bytes.length;
}

// ============================================================================
// HOME ASSISTANT MQTT DISCOVERY
// ============================================================================

function deviceBlock(ip) {
  return '"dev":{"ids":["rs485_' + INFO.id + '"],"name":"RS485 bridge",' +
    '"mf":"Shelly","mdl":"Pro Modbus RS485 Add-on","cu":"http://' + ip + '"}';
}

function announceOne(component, object, body, ip) {
  let topic = CONFIG.discoveryPrefix + '/' + component + '/rs485_' + INFO.id +
    '/' + object + '/config';
  let payload = '{' + body + ',"uniq_id":"rs485_' + INFO.id + '_' + object +
    '",' + deviceBlock(ip) + '}';
  MQTT.publish(topic, payload, 0, true);
}

function announceDiscovery() {
  let ip = '';
  let wifi = Shelly.getComponentStatus('wifi');
  if (wifi !== null && wifi.sta_ip !== null) ip = wifi.sta_ip;
  let eth = Shelly.getComponentStatus('eth');
  if (eth !== null && eth.ip !== null) ip = eth.ip;

  // The decoding lives in the template, never on the device.
  let hexTemplate =
    "{% set p = value | base64_decode(encoding=None) %}" +
    "{% set ns = namespace(s='') %}" +
    "{% for b in p %}{% set ns.s = ns.s ~ '%02x' | format(b) %}{% endfor %}" +
    '{{ ns.s[:255] }}';

  announceOne('sensor', 'last_frame', '"name":"Last frame","stat_t":"' + T_RX +
    '","ic":"mdi:console-network","val_tpl":"' + hexTemplate + '"', ip);
  announceOne('sensor', 'frame_len', '"name":"Frame length","stat_t":"' + T_RX +
    '","unit_of_meas":"B","ic":"mdi:ruler","val_tpl":"' +
    '{{ value | base64_decode(encoding=None) | length }}"', ip);
  announceOne('sensor', 'rx_frames', '"name":"Frames received","stat_t":"' +
    T_STATUS + '","stat_cla":"total_increasing","ic":"mdi:arrow-down-bold-box"' +
    ',"val_tpl":"{{ value_json.rx_frames }}"', ip);
  announceOne('sensor', 'tx_frames', '"name":"Frames sent","stat_t":"' +
    T_STATUS + '","stat_cla":"total_increasing","ic":"mdi:arrow-up-bold-box"' +
    ',"val_tpl":"{{ value_json.tx_frames }}"', ip);
  announceOne('sensor', 'line', '"name":"Line","stat_t":"' + T_STATUS +
    '","ent_cat":"diagnostic","ic":"mdi:speedometer","val_tpl":"' +
    '{{ value_json.baud }} {{ value_json.format }}"', ip);
  announceOne('sensor', 'error', '"name":"Error","stat_t":"' + T_STATUS +
    '","ent_cat":"diagnostic","ic":"mdi:alert-circle-outline","val_tpl":"' +
    "{{ value_json.err if value_json.err else 'none' }}\"", ip);
  announceOne('binary_sensor', 'online', '"name":"Bridge","stat_t":"' +
    T_STATUS + '","dev_cla":"connectivity","exp_aft":60,"val_tpl":"' +
    "{{ 'ON' if value_json.mqtt else 'OFF' }}\"", ip);

  print('RS485 discovery published for ' + INFO.id);
}

// ============================================================================
// EVENT HANDLERS
// ============================================================================

function onSerialData(data) {
  // An uncaught error inside a handler kills the whole script.
  try {
    if (typeof data !== 'string' || data.length === 0) return;
    state.buf = state.buf + data;
    if (state.buf.length >= CONFIG.maxFrame) flushFrame();
  } catch (e) {
    state.err = 'rx:' + JSON.stringify(e);
  }
}

/**
 * One repeating timer owns the framing. Arming a fresh one-shot per chunk and
 * clearing it again does not reliably fire, and frames then only ever close on
 * the maxFrame path. A buffer that stopped growing for a whole tick is a frame.
 */
function onFramerTick() {
  try {
    if (state.buf.length === 0) {
      state.seen = 0;
      return;
    }
    if (state.buf.length === state.seen) flushFrame();
    else state.seen = state.buf.length;
  } catch (e) {
    state.err = 'framer:' + JSON.stringify(e);
  }
}

function onTxBase64(topic, message) {
  try {
    enqueue(atob(message));
  } catch (e) {
    state.err = 'tx:' + JSON.stringify(e);
  }
}

function onTxHex(topic, message) {
  try {
    enqueue(fromHex(message));
  } catch (e) {
    state.err = 'txhex:' + JSON.stringify(e);
  }
}

function onHttpTx(request, response) {
  let queued = 0;
  try {
    let b64 = queryValue(request.query, 'b64');
    let hex = queryValue(request.query, 'hex');
    if (b64 !== null) queued = enqueue(atob(b64));
    else if (hex !== null) queued = enqueue(fromHex(hex));
    else if (request.body !== undefined && request.body !== null &&
             request.body !== '') queued = enqueue(atob(request.body));
  } catch (e) {
    state.err = 'http_tx:' + JSON.stringify(e);
  }
  response.code = queued > 0 ? 200 : 400;
  response.body = JSON.stringify({ queued: queued });
  response.send();
}

function onHttpStatus(request, response) {
  response.code = 200;
  response.body = snapshot();
  response.send();
}

function onHeartbeat() {
  if (!isMqttUsable()) return;
  // The broker is not connected yet when init() runs, so the announcement
  // waits here until it is, and is made once.
  if (CONFIG.discovery && !state.announced) {
    announceDiscovery();
    state.announced = true;
  }
  MQTT.publish(T_STATUS, snapshot(), 0, true);
}

/**
 * THE RECEIVER STAYS OFF UNTIL THE PORT HAS ACTUALLY TRANSMITTED ONCE.
 * Before the first send() carrying real bytes not one byte is ever received,
 * and immediately after it every byte is. None of send(''), write(''), a
 * repeated configure() or re-registering recv() wakes it - only bytes on the
 * wire do. So the bridge primes itself with a single 0xFF, the gentlest byte
 * there is: on an idle-high line only its start bit moves the pair. Set
 * CONFIG.primeHex to '' on a bus where even one stray byte matters.
 */
function onPrime() {
  if (CONFIG.primeHex === '') return;
  let sent = state.uart.send(fromHex(CONFIG.primeHex));
  print('RS485 primed receiver with ' + CONFIG.primeHex + ' -> ' +
    JSON.stringify(sent));
}

// ============================================================================
// INITIALIZATION
// ============================================================================

function init() {
  let serial = Shelly.getComponentConfig('serial', CONFIG.serialId);
  if (serial !== null && serial.serial !== undefined) {
    state.baud = serial.serial.baud;
    state.format = serial.serial.format;
  }

  if (typeof UART === 'undefined') {
    // The mode gate hides the symbol entirely - it is absent, not null, so a
    // null check is not enough.
    print('RS485: no UART. serial:' + JSON.stringify(CONFIG.serialId) +
      ' must be mode=js_uart.');
    state.err = 'no_uart';
    return;
  }

  state.uart = UART.get(CONFIG.uartId);
  if (state.uart === null) {
    print('RS485: UART.get returned null - another script holds the port.');
    state.err = 'uart_busy';
    return;
  }

  state.uart.configure({ baud: state.baud, format: state.format });
  state.uart.recv(onSerialData);
  Timer.set(CONFIG.gapMs, true, onFramerTick);

  if (isMqttEnabled()) {
    MQTT.subscribe(T_TX, onTxBase64);
    MQTT.subscribe(T_TX_HEX, onTxHex);
  } else {
    print('RS485: MQTT disabled - HTTP endpoints only.');
  }

  HTTPServer.registerEndpoint('tx', onHttpTx);
  HTTPServer.registerEndpoint('status', onHttpStatus);

  onPrime();
  Timer.set(10000, true, onHeartbeat);
  onHeartbeat();

  print('RS485 bridge up: ' + state.baud + ' ' + state.format + ', topic ' +
    TOPIC);
}

init();
