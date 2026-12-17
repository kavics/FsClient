const { randomUUID } = require('crypto');
const path = require('path');
const { createFlightDatabase } = require('./database');

const POSITION_SAMPLE_INTERVAL_MS = 1000;
const POSITION_SAVE_INTERVAL_MS = 5000;

function flightError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isValidPosition(position) {
  return Number.isFinite(position.latitude)
    && Number.isFinite(position.longitude)
    && Math.abs(position.latitude) <= 90
    && Math.abs(position.longitude) <= 180;
}

function optionalFiniteNumber(value) {
  return Number.isFinite(value) ? value : null;
}

function createFlightTrackingFeature(io, {
  databasePath = path.join(__dirname, '..', 'data', 'flights.sqlite'),
  findAirportByCode,
  getSimulatorSnapshot,
}) {
  const store = createFlightDatabase(databasePath);
  let activeFlight = store.getActiveFlight();
  let pendingPositions = [];
  let startingFlight = false;
  let closed = false;

  function snapshot() {
    if (!activeFlight) return null;
    return {
      ...activeFlight,
      origin: { ...activeFlight.origin },
      destination: { ...activeFlight.destination },
      positions: activeFlight.positions.map((position) => ({ ...position })),
    };
  }

  function resolveAirport(code, airport) {
    if (!airport) {
      throw flightError('AIRPORT_NOT_FOUND', `Nem található repülőtér ezzel a kóddal: ${code}.`);
    }
    return {
      code,
      name: airport.place?.name || code,
      latitude: airport.latitude,
      longitude: airport.longitude,
    };
  }

  async function startFlight(payload = {}) {
    if (activeFlight || startingFlight) {
      throw flightError('ACTIVE_FLIGHT_EXISTS', 'Már van aktív repülés a szerveren.');
    }

    const originCode = typeof payload.originCode === 'string' ? payload.originCode.trim().toUpperCase() : '';
    const destinationCode = typeof payload.destinationCode === 'string'
      ? payload.destinationCode.trim().toUpperCase()
      : '';
    if (!/^[A-Z0-9]{3,4}$/.test(originCode) || !/^[A-Z0-9]{3,4}$/.test(destinationCode)) {
      throw flightError('INVALID_REQUEST', 'Adj meg két érvényes, 3 vagy 4 karakteres repülőtér-kódot.');
    }

    const simulator = getSimulatorSnapshot();
    if (!simulator.connected || !isValidPosition(simulator)) {
      throw flightError('SIMCONNECT_UNAVAILABLE', 'A repülés csak aktív SimConnect-kapcsolattal és érvényes pozícióval indítható.');
    }

    startingFlight = true;
    try {
      const [originResult, destinationResult] = await Promise.all([
        findAirportByCode(originCode),
        findAirportByCode(destinationCode),
      ]);
      if (activeFlight) {
        throw flightError('ACTIVE_FLIGHT_EXISTS', 'Már van aktív repülés a szerveren.');
      }
      const currentSimulator = getSimulatorSnapshot();
      if (!currentSimulator.connected || !isValidPosition(currentSimulator)) {
        throw flightError('SIMCONNECT_UNAVAILABLE', 'A szimulátor közben leválasztódott; a repülés nem indítható el.');
      }

      const flight = {
        flightId: randomUUID(),
        status: 'active',
        startTime: Date.now(),
        endTime: null,
        sequence: 0,
        origin: resolveAirport(originCode, originResult),
        destination: resolveAirport(destinationCode, destinationResult),
        positions: [],
      };
      store.insertFlight(flight);
      activeFlight = flight;
      pendingPositions = [];
      io.emit('flight:started', { ...snapshot(), positions: [] });
      return snapshot();
    } finally {
      startingFlight = false;
    }
  }

  function samplePosition() {
    if (!activeFlight) return null;
    const simulator = getSimulatorSnapshot();
    if (!simulator.connected || !isValidPosition(simulator)) return null;

    const position = {
      sequence: activeFlight.sequence + 1,
      timestamp: Date.now(),
      latitude: simulator.latitude,
      longitude: simulator.longitude,
      altitude: optionalFiniteNumber(simulator.altitude),
      heading: optionalFiniteNumber(simulator.heading),
      groundSpeed: optionalFiniteNumber(simulator.groundSpeed),
    };
    activeFlight.sequence = position.sequence;
    activeFlight.positions.push(position);
    pendingPositions.push(position);

    const update = { flightId: activeFlight.flightId, position };
    io.emit('flight:position-update', update);
    return update;
  }

  function flushPositions() {
    if (!activeFlight || pendingPositions.length === 0) return;
    const batch = pendingPositions;
    store.insertPositions(activeFlight.flightId, batch);
    pendingPositions = [];
  }

  function endFlight() {
    if (!activeFlight) return null;
    flushPositions();

    const endedFlight = {
      flightId: activeFlight.flightId,
      status: 'completed',
      endTime: Date.now(),
      totalDuration: Date.now() - activeFlight.startTime,
    };
    if (!store.finishFlight(endedFlight.flightId, endedFlight.endTime)) {
      throw flightError('FLIGHT_NOT_ACTIVE', 'Az aktív repülés nem található az adatbázisban.');
    }

    activeFlight = null;
    pendingPositions = [];
    io.emit('flight:ended', endedFlight);
    return endedFlight;
  }

  io.on('connection', (socket) => {
    socket.on('flight:sync-request', () => {
      socket.emit('flight:sync-response', snapshot());
    });

    socket.on('flight:start-request', (payload = {}, acknowledge = () => {}) => {
      Promise.resolve()
        .then(() => startFlight(payload))
        .then((flight) => acknowledge({ ok: true, flight }))
        .catch((error) => acknowledge({
          ok: false,
          error: {
            code: error.code || 'FLIGHT_START_FAILED',
            message: error.message || 'Nem sikerült elindítani a repülést.',
          },
        }));
    });
  });

  const sampleTimer = setInterval(samplePosition, POSITION_SAMPLE_INTERVAL_MS);
  const saveTimer = setInterval(() => {
    try {
      flushPositions();
    } catch (error) {
      console.error('Flight position batch save failed:', error);
    }
  }, POSITION_SAVE_INTERVAL_MS);
  sampleTimer.unref?.();
  saveTimer.unref?.();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(sampleTimer);
      clearInterval(saveTimer);
      try {
        flushPositions();
      } catch (error) {
        console.error('Unable to flush flight positions while closing:', error);
      } finally {
        store.close();
      }
    },
    endFlight,
    getActiveFlight: snapshot,
    samplePosition,
    startFlight,
  };
}

module.exports = { createFlightTrackingFeature };
