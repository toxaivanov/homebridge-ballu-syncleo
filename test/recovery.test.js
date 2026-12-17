const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const dgram = require('node:dgram');
const bonjour = require('bonjour-service');
const { Syncleo } = require('../dist/syncleo');

const mac = '020000000001';
const link = 'rusklimat://device-share/rusclimate/69/' + mac + '?token=' + '01'.repeat(16);

// Feed real bonjour-service browsers synthetic LAN responses, including
// changes where the service name stays the same and no goodbye is sent.
function setup(t) {
  const networks = [];
  const original = bonjour.Bonjour;
  t.after(() => { bonjour.Bonjour = original; });
  bonjour.Bonjour = class {
    constructor() {
      this.mdns = new EventEmitter();
      this.mdns.query = () => {};
      networks.push(this.mdns);
    }
    find(opts, up) { return new bonjour.Browser(this.mdns, opts, up); }
    destroy() { this.mdns.closed = true; }
  };
  const attempts = [];
  t.mock.method(dgram, 'createSocket', () => {
    const socket = new EventEmitter();
    socket.connect = (port, ip) => {
      attempts.push([ip, port]);
      socket.emit('error', new Error('unreachable'));
    };
    socket.close = () => {};
    return socket;
  });
  return { networks, attempts };
}

function startClient(t) {
  const { networks, attempts } = setup(t);
  const client = new Syncleo(link);
  t.after(() => client.stop());
  client.start();
  return { client, networks, attempts };
}

function announce(network, { ip = '192.0.2.1', port = 1234, key = '11', id = mac } = {}) {
  const type = '_syncleo._udp.local';
  const name = id + '.' + type;
  const host = id + '.local';
  const txt = ['macaddr=' + id, 'devtype=69', 'curve=29', 'protocol=2', 'public=' + key.repeat(32)];
  network.emit('response', {
    answers: [{ name: type, type: 'PTR', ttl: 120, data: name }],
    additionals: [
      { name, type: 'SRV', ttl: 120, data: { port, target: host } },
      { name, type: 'TXT', ttl: 120, data: txt.map(x => Buffer.from(x)) },
      { name: host, type: 'A', ttl: 120, data: ip },
    ],
  }, { address: ip });
}

test('port and key changes trigger a single refresh each for the configured device', async t => {
  const { client, networks, attempts } = startClient(t);
  let discoveries = 0;
  client.on('discovered', () => discoveries++);
  announce(networks[0]);
  announce(networks[0], { id: '020000000002' });
  announce(networks[0], { port: 4567 });
  announce(networks[0], { port: 4567, key: '22' });
  announce(networks[0], { port: 4567, key: '22' });
  assert.equal(discoveries, 3);
  await assert.rejects(client.exchange(), /unreachable/);
  assert.deepEqual(attempts, [['192.0.2.1', 4567]]);
});

test('a failed command initiates fresh discovery and the next poll uses the new IP', async t => {
  const { client, networks, attempts } = startClient(t);
  announce(networks[0]);
  await assert.rejects(client.exchange([[1, 1]]), /unreachable/);
  assert.equal(networks[0].closed, true);
  assert.equal(networks[0].listenerCount('response'), 0);
  announce(networks[1], { ip: '192.0.2.5' });
  announce(networks[0]);
  await assert.rejects(client.exchange(), /unreachable/);
  assert.deepEqual(attempts, [['192.0.2.1', 1234], ['192.0.2.5', 1234]]);
  assert.equal(networks.length, 2);
});

test('missed discovery is retried on polling and stops on removal', async t => {
  const { client, networks } = startClient(t);
  await assert.rejects(client.exchange(), /not been discovered/);
  assert.equal(networks.length, 2);
  announce(networks[1]);
  client.stop();
  await assert.rejects(client.exchange());
  assert.ok(networks.every(n => n.closed && n.listenerCount('response') === 0));
});

test('HomeKit recovers fan and CO2 readings on the same accessory after an outage', async t => {
  const hap = await import('@homebridge/hap-nodejs');
  const { networks } = setup(t);
  const api = new EventEmitter();
  const registered = [];
  let Platform;
  Object.assign(api, {
    hap, platformAccessory: hap.Accessory,
    user: { configPath: () => __filename },
    registerPlatform: (_, ctor) => { Platform = ctor; },
    registerPlatformAccessories: (_, __, list) => registered.push(...list),
    updatePlatformAccessories() {},
  });
  require('../dist')(api);
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  new Platform({ warn: log, info: log }, { devices: [{ shareLink: link }] }, api);
  t.after(() => api.emit('shutdown'));
  let state = { mode: 1, speed: 2, co2: 600 };
  t.mock.method(Syncleo.prototype, 'session', async () => {
    if (!state) throw new Error('timeout');
    return state;
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setInterval'] });
  api.emit('didFinishLaunching');
  announce(networks[0]);
  await flush();
  const [device] = registered;
  const { Service, Characteristic: C } = hap;
  const fan = device.getService(Service.Fanv2);
  const co2 = device.getService(Service.CarbonDioxideSensor);
  const speed = fan.getCharacteristic(C.RotationSpeed);
  assert.equal(await speed.handleGetRequest(), 29);
  assert.equal(co2.getCharacteristic(C.CarbonDioxideLevel).value, 600);

  state = null;
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(co2.getCharacteristic(C.StatusActive).value, false);
  await assert.rejects(speed.handleGetRequest(), code => code === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

  state = { mode: 1, speed: 4, co2: 810 };
  announce(networks[1], { ip: '192.0.2.5' });
  await flush();
  assert.equal(registered.length, 1);
  assert.equal(await speed.handleGetRequest(), 57);
  assert.equal(co2.getCharacteristic(C.StatusActive).value, true);
  assert.equal(co2.getCharacteristic(C.CarbonDioxideLevel).value, 810);
  assert.ok(logs.some(line => line.includes('online')));
  assert.ok(logs.every(line => !line.includes(link)));
});

test('a stalled UDP connect releases the queue and the cached endpoint still works without mDNS', async t => {
  const { client, networks, attempts } = startClient(t);
  announce(networks[0]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  dgram.createSocket.mock.mockImplementationOnce(() => {
    const socket = new EventEmitter();
    socket.connect = () => {};
    socket.close = () => {};
    return socket;
  });
  const pending = assert.rejects(client.exchange(), /did not confirm/);
  const next = assert.rejects(client.exchange(), /unreachable/);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(3000);
  await Promise.all([pending, next]);
  assert.deepEqual(attempts, [['192.0.2.1', 1234]]);
  assert.equal(networks.length, 2);
});
