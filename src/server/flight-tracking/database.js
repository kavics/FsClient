const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA_VERSION = 1;

function createFlightDatabase(databasePath) {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const currentVersion = db.pragma('user_version', { simple: true });
  if (currentVersion > SCHEMA_VERSION) {
    db.close();
    throw new Error(`Flight database version ${currentVersion} is newer than supported`);
  }
  if (currentVersion < 1) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE flights (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('active', 'completed')),
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          origin_code TEXT NOT NULL,
          origin_name TEXT NOT NULL,
          origin_latitude REAL NOT NULL,
          origin_longitude REAL NOT NULL,
          destination_code TEXT NOT NULL,
          destination_name TEXT NOT NULL,
          destination_latitude REAL NOT NULL,
          destination_longitude REAL NOT NULL,
          last_sequence INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX flights_single_active
          ON flights (status) WHERE status = 'active';
        CREATE TABLE flight_positions (
          flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE CASCADE,
          sequence INTEGER NOT NULL,
          timestamp INTEGER NOT NULL,
          latitude REAL NOT NULL,
          longitude REAL NOT NULL,
          altitude REAL,
          heading REAL,
          ground_speed REAL,
          PRIMARY KEY (flight_id, sequence)
        );
      `);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }

  const selectActiveFlight = db.prepare("SELECT * FROM flights WHERE status = 'active'");
  const selectPositions = db.prepare(`
    SELECT sequence, timestamp, latitude, longitude, altitude, heading, ground_speed
    FROM flight_positions
    WHERE flight_id = ?
    ORDER BY sequence
  `);
  const insertFlight = db.prepare(`
    INSERT INTO flights (
      id, status, started_at,
      origin_code, origin_name, origin_latitude, origin_longitude,
      destination_code, destination_name, destination_latitude, destination_longitude
    ) VALUES (
      @flightId, 'active', @startTime,
      @originCode, @originName, @originLatitude, @originLongitude,
      @destinationCode, @destinationName, @destinationLatitude, @destinationLongitude
    )
  `);
  const insertPosition = db.prepare(`
    INSERT INTO flight_positions (
      flight_id, sequence, timestamp, latitude, longitude, altitude, heading, ground_speed
    ) VALUES (
      @flightId, @sequence, @timestamp, @latitude, @longitude, @altitude, @heading, @groundSpeed
    )
  `);
  const updateLastSequence = db.prepare(`
    UPDATE flights SET last_sequence = MAX(last_sequence, ?) WHERE id = ?
  `);
  const insertPositions = db.transaction((flightId, positions) => {
    for (const position of positions) {
      insertPosition.run({ flightId, ...position });
    }
    if (positions.length > 0) {
      updateLastSequence.run(positions[positions.length - 1].sequence, flightId);
    }
  });
  const finishFlight = db.prepare(`
    UPDATE flights SET status = 'completed', ended_at = ?
    WHERE id = ? AND status = 'active'
  `);

  function toFlight(row) {
    if (!row) return null;
    return {
      flightId: row.id,
      status: row.status,
      startTime: row.started_at,
      endTime: row.ended_at,
      sequence: row.last_sequence,
      origin: {
        code: row.origin_code,
        name: row.origin_name,
        latitude: row.origin_latitude,
        longitude: row.origin_longitude,
      },
      destination: {
        code: row.destination_code,
        name: row.destination_name,
        latitude: row.destination_latitude,
        longitude: row.destination_longitude,
      },
      positions: selectPositions.all(row.id).map((position) => ({
        sequence: position.sequence,
        timestamp: position.timestamp,
        latitude: position.latitude,
        longitude: position.longitude,
        altitude: position.altitude,
        heading: position.heading,
        groundSpeed: position.ground_speed,
      })),
    };
  }

  return {
    close: () => db.close(),
    finishFlight: (flightId, endTime) => finishFlight.run(endTime, flightId).changes > 0,
    getActiveFlight: () => toFlight(selectActiveFlight.get()),
    insertFlight: (flight) => insertFlight.run(flight),
    insertPositions: (flightId, positions) => insertPositions(flightId, positions),
  };
}

module.exports = { createFlightDatabase };
