// Afwezigheid: is er iemand thuis, en staat de Nest op Eco?

export const PRESENCE_TYPES = ['OccupancySensor', 'MotionSensor', 'Switch', 'SecuritySystem'];

// HomeKit-beveiligingssysteem: 0 thuis, 1 weg, 2 nacht, 3 uit, 4 alarm.
const SECURITY_AWAY = 1;
export const ECO_TYPES = ['Switch'];

function truthy(v) {
  return v === true || v === 1;
}

// Geeft true als dit accessoire zegt dat er iemand thuis is.
export function isPresent(acc) {
  const v = acc?.values || {};
  if (acc?.type === 'OccupancySensor') return truthy(v.OccupancyDetected);
  if (acc?.type === 'MotionSensor') return truthy(v.MotionDetected);
  if (acc?.type === 'Switch') return truthy(v.On);
  // Alleen de stand "weg" betekent dat er niemand thuis is.
  if (acc?.type === 'SecuritySystem') return v.SecuritySystemCurrentState !== SECURITY_AWAY;
  return false;
}

/**
 * sensors: de gevonden aanwezigheidssensoren (null = niet gevonden)
 * eco:     true/false als er een Eco-schakelaar is, anders null
 * Ontbreekt een sensor, dan neemt de app aan dat er iemand thuis is. Liever te warm dan te koud.
 */
export function evaluatePresence({ sensors = [], eco = null }) {
  const configured = sensors.length > 0;
  const allFound = configured && sensors.every(Boolean);
  const nobodyHome = allFound && !sensors.some(isPresent);
  const missing = configured && !allFound;
  let reason = null;
  if (nobodyHome) reason = 'Niemand thuis.';
  else if (eco === true) reason = 'Nest staat op Eco.';
  return { nobodyHome, eco, away: nobodyHome || eco === true, missing, reason };
}
