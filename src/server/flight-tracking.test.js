const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { createFlightTrackingFeature } = require('./flight-tracking/service');

class FakeSocket {
  constructor() {
    this.handlers = new Map();
    this.sent = [];
  }

  on(eventName, handler) {
    this.handlers.set(eventName, handler);
  }

  emit(eventName, payload) {
    this.sent.push({ eventName, payload });
  }

  request(eventName, payload) {
    return new Promise((resolve) => this.handlers.get(eventName)(payload, resolve));
  }

  receive(eventName, payload) {
    this.handlers.get(eventName)?.(payload);
  }
}

class FakeIo {
  constructor() {
    this.sockets = [];
  }

  on(eventName, handler) {
    if (eventName === 'connection') this.connect = handler;
  }

  emit(eventName, payload) {
    for (const socket of this.sockets) socket.emit(eventName, payload);
  }

  addSocket() {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    this.connect(socket);
    return socket;
  }
}

function createFixture({ connected = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fsclient-flight-'));
  const databasePath = path.join(directory, 'flights.sqlite');
  const io = new FakeIo();
  const simulator = {
    connected,
    latitude: 47.4379,
    longitude: 19.2374,
    altitude: 100,
    heading: 180,
    groundSpeed: 0,
  };
  const feature = createFlightTrackingFeature(io, {
    databasePath,
    findAirportByCode: async (code) => ({
      latitude: code === 'LHBP' ? 47.4379 : 40.4168,
      longitude: code === 'LHBP' ? 19.2374 : -3.6275,
      place: { name: code === 'LHBP' ? 'Budapest' : 'Madrid' },
    }),
    getSimulatorSnapshot: () => simulator,
  });

  return {
    databasePath,
    directory,
    feature,
    io,
    simulator,
    close() {
      feature.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('synchronizes the active flight and persists position batches across server restarts', async () => {
  const fixture = createFixture();
  try {
    const socket = fixture.io.addSocket();
    socket.receive('flight:sync-request');
    assert.deepEqual(socket.sent.at(-1), {
      eventName: 'flight:sync-response',
      payload: null,
    });

    const start = await socket.request('flight:start-request', {
      originCode: 'LHBP',
      destinationCode: 'LEMD',
    });
    assert.equal(start.ok, true);
    assert.equal(start.flight.origin.code, 'LHBP');
    assert.equal(start.flight.destination.code, 'LEMD');
    assert.equal(socket.sent.at(-1).eventName, 'flight:started');

    fixture.feature.samplePosition();
    fixture.simulator.latitude = 47.5;
    fixture.simulator.longitude = 19.3;
    fixture.feature.samplePosition();
    fixture.feature.flushPositions();

    socket.receive('flight:sync-request');
    const synchronized = socket.sent.at(-1).payload;
    assert.equal(synchronized.flightId, start.flight.flightId);
    assert.equal(synchronized.positions.length, 2);
    assert.deepEqual(synchronized.positions.map(({ sequence }) => sequence), [1, 2]);

    fixture.feature.close();
    const restartedFeature = createFlightTrackingFeature(fixture.io, {
      databasePath: fixture.databasePath,
      findAirportByCode: async () => null,
      getSimulatorSnapshot: () => fixture.simulator,
    });
    assert.equal(restartedFeature.getActiveFlight().flightId, start.flight.flightId);
    assert.equal(restartedFeature.getActiveFlight().positions.length, 2);
    restartedFeature.close();
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('rejects another start while a flight is active and only samples simulator positions', async () => {
  const fixture = createFixture();
  try {
    const socket = fixture.io.addSocket();
    const started = await socket.request('flight:start-request', {
      originCode: 'LHBP',
      destinationCode: 'LEMD',
    });
    assert.equal(started.ok, true);

    const rejected = await socket.request('flight:start-request', {
      originCode: 'LEMD',
      destinationCode: 'LHBP',
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, 'ACTIVE_FLIGHT_EXISTS');
    assert.equal(fixture.feature.getActiveFlight().flightId, started.flight.flightId);
    assert.equal(socket.handlers.has('flight:position-update'), false);

    fixture.simulator.connected = false;
    assert.equal(fixture.feature.samplePosition(), null);
    assert.equal(fixture.feature.getActiveFlight().positions.length, 0);
  } finally {
    fixture.close();
  }
});

test('requires a connected simulator before starting a flight', async () => {
  const fixture = createFixture({ connected: false });
  try {
    const socket = fixture.io.addSocket();
    const result = await socket.request('flight:start-request', {
      originCode: 'LHBP',
      destinationCode: 'LEMD',
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'SIMCONNECT_UNAVAILABLE');
    assert.equal(fixture.feature.getActiveFlight(), null);
  } finally {
    fixture.close();
  }
});

test('completes the active flight and allows a later flight', async () => {
  const fixture = createFixture();
  try {
    const socket = fixture.io.addSocket();
    const first = await socket.request('flight:start-request', {
      originCode: 'LHBP',
      destinationCode: 'LEMD',
    });
    const ended = fixture.feature.endFlight();
    assert.equal(ended.flightId, first.flight.flightId);
    assert.equal(fixture.feature.getActiveFlight(), null);

    const second = await socket.request('flight:start-request', {
      originCode: 'LEMD',
      destinationCode: 'LHBP',
    });
    assert.equal(second.ok, true);
    assert.notEqual(second.flight.flightId, first.flight.flightId);
  } finally {
    fixture.close();
  }
});
