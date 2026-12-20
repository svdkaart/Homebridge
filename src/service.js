// De regelkring: elke minuut status ophalen, beslissen, aansturen, opslaan.

import { decide, updateRates, STRATEGIES, DEFAULT_TUNING } from './controller.js';
import { PriceService, compareHeatCost } from './prices.js';
import { evaluatePresence, PRESENCE_TYPES, ECO_TYPES } from './presence.js';
import { validateSchedule } from './schedule.js';
import {
  findService, readThermostat, readAirco, readTemp,
  aircoWrites, thermostatWrites, THERMOSTAT_TYPES, AIRCO_TYPES, SENSOR_TYPES,
} from './devices.js';

const MANUAL_OVERRIDE_MINUTES = 180;

export class ClimateService {
  constructor({ config, client, storage, clock = () => new Date(), log = console, prices = null }) {
    this.config = config;
    // Prijzen alleen gebruiken als "prices": { "enabled": true } in config.json staat.
    this.pricesEnabled = Boolean(prices) || config.prices?.enabled === true;
    this.prices = this.pricesEnabled ? (prices || new PriceService(config.prices, log)) : null;
    this.economics = null;
    this.client = client;
    this.storage = storage;
    this.clock = clock;
    this.log = log;
    this.lastStatus = null;
    this.lastError = null;
    this.events = [];

    const saved = storage.loadState() || {};
    const base = config.settings || {};
    this.settings = {
      strategy: base.strategy || 'hybride',
      setbackTemperature: base.setbackTemperature ?? 16,
      schedule: validateSchedule(base.schedule || []),
      cooling: { enabled: false, margin: 1.5, ...(base.cooling || {}) },
      tuning: { ...DEFAULT_TUNING, ...(base.tuning || {}) },
      ...(saved.settings || {}),
    };
    this.memory = {
      aircoOn: {}, aircoSince: {}, rates: {}, rateWindows: {}, overrides: {}, away: false, disabled: false, lastWrite: {}, ecoByApp: false,
      ...(saved.memory || {}),
    };
  }

  persist() {
    this.storage.saveState({ settings: this.settings, memory: this.memory });
  }

  event(text) {
    const e = { t: this.clock().getTime(), text };
    this.events.unshift(e);
    this.events.length = Math.min(this.events.length, 50);
    this.log.info?.(`[klimaat] ${text}`);
  }

  async tick() {
    const now = this.clock();
    const nowMs = now.getTime();
    try {
      const accessories = await this.client.getAccessories();
      const nestAcc = findService(accessories, this.config.thermostat?.name, THERMOSTAT_TYPES);
      const thermostat = readThermostat(nestAcc);

      const rooms = (this.config.rooms || []).map((r) => {
        const aircoAcc = findService(accessories, r.airco, AIRCO_TYPES);
        const sensorAcc = r.sensor ? findService(accessories, r.sensor, SENSOR_TYPES) : null;
        let temp = null;
        let source = null;
        if (r.useThermostatSensor && thermostat.temp != null) { temp = thermostat.temp; source = 'nest'; }
        else if (sensorAcc && readTemp(sensorAcc) != null) { temp = readTemp(sensorAcc); source = 'sensor'; }
        else if (aircoAcc && readTemp(aircoAcc) != null) { temp = readTemp(aircoAcc); source = 'airco'; }
        return { id: r.id, name: r.name, temp, source, aircoAcc, airco: readAirco(aircoAcc) };
      });

      if (!this.memory.disabled) this.detectManualChanges(rooms, nowMs);
      updateRates(this.memory, rooms, nowMs);

      // Verlopen overrides opruimen
      for (const [id, until] of Object.entries(this.memory.overrides)) {
        if (until <= nowMs) delete this.memory.overrides[id];
      }

      // Buitentemperatuur en energieprijzen
      const outdoorAcc = this.config.outdoorSensor ? findService(accessories, this.config.outdoorSensor, SENSOR_TYPES) : null;
      const outdoor = outdoorAcc ? readTemp(outdoorAcc) : null;
      let price = null;
      let eco = null;
      if (this.prices) {
        await this.prices.refresh(now);
        price = this.prices.current(now);
        eco = compareHeatCost({
          electricity: price.electricity, gas: price.gas, outdoor, cfg: this.prices.cfg, previous: this.memory.priceChoice,
        });
      }
      if (eco && this.settings.strategy === 'slim' && this.memory.priceChoice && eco.choice !== this.memory.priceChoice) {
        this.event(eco.choice === 'airco'
          ? `Airco is nu goedkoper (${fmtCt(eco.aircoHeat)} tegen ${fmtCt(eco.gasHeat)} per kWh warmte)`
          : `Gas is nu goedkoper (${fmtCt(eco.gasHeat)} tegen ${fmtCt(eco.aircoHeat)} per kWh warmte)`);
      }
      if (eco) this.memory.priceChoice = eco.choice;
      this.economics = eco ? { ...eco, live: price.live, error: price.error } : null;
      if (!this.prices && this.settings.strategy === 'slim') this.settings.strategy = 'hybride';

      const presence = await this.checkPresence(accessories);

      // Afwezig: eventueel een eigen, lagere temperatuur voor de Nest (zoals Eco).
      const away = this.memory.away || presence.away;
      const awayTemp = Number(this.config.away?.temperature);
      const settingsNow = away && Number.isFinite(awayTemp)
        ? { ...this.settings, setbackTemperature: awayTemp }
        : this.settings;

      const decision = this.memory.disabled
        ? {
          mode: 'uit',
          target: null,
          strategy: this.settings.strategy,
          next: null,
          thermostatCmd: null,
          aircoCmds: {},
          reasons: ['De app staat uit. Hij stuurt de Nest en de airco\'s niet aan.'],
        }
        : decide({
          now,
          settings: settingsNow,
          rooms,
          thermostat,
          memory: { ...this.memory, away: this.memory.away || presence.away },
          economics: this.economics,
        });
      // Bij uitzetten: alleen de airco's uitzetten die de app zelf aanzette.
      if (this.memory.disabled) {
        for (const r of rooms) {
          if (this.memory.aircoOn[r.id] && r.aircoAcc) decision.aircoCmds[r.id] = { mode: 'off' };
        }
      }
      if (presence.reason) decision.reasons.unshift(presence.reason);
      if (presence.missing) decision.reasons.push('Aanwezigheidssensor niet gevonden, de app neemt aan dat er iemand thuis is.');
      // In Eco-stand weigert de Nest een nieuwe temperatuur. Dan laten we hem met rust.
      if (presence.eco === true) decision.thermostatCmd = null;
      this.presence = presence;

      // Nest aansturen
      if (nestAcc && decision.thermostatCmd) {
        for (const [type, value] of thermostatWrites(nestAcc, decision.thermostatCmd)) {
          try {
            await this.write(nestAcc, type, value, `Nest doel naar ${value}°C`);
            this.nestRefused = false;
          } catch (err) {
            // Bij afwezigheid staat de Nest vaak zelf op Eco en weigert hij een nieuwe
            // temperatuur. Dat is prima: dan stookt hij al niet. Geen foutmelding.
            if (!presence.away) throw err;
            if (!this.nestRefused) this.event('Nest weigert nieuwe temperatuur, waarschijnlijk staat hij zelf op Eco');
            this.nestRefused = true;
          }
        }
      }

      // Airco's aansturen
      for (const r of rooms) {
        const cmd = decision.aircoCmds[r.id];
        if (!cmd || !r.aircoAcc) continue;
        const writes = aircoWrites(r.aircoAcc, cmd);
        for (const [type, value] of writes) {
          await this.write(r.aircoAcc, type, value, null);
        }
        if (writes.length) {
          this.event(cmd.mode === 'off'
            ? `${r.name}: airco uit`
            : `${r.name}: airco ${cmd.mode === 'heat' ? 'verwarmen' : 'koelen'} op ${cmd.setpoint}°C (kamer ${r.temp}°C)`);
          this.memory.lastWrite[r.id] = nowMs;
        }
        const newMode = cmd.mode === 'off' ? null : cmd.mode;
        if (newMode !== (this.memory.aircoOn[r.id] || null)) this.memory.aircoSince[r.id] = nowMs;
        this.memory.aircoOn[r.id] = newMode;
      }

      this.lastStatus = {
        t: nowMs,
        decision,
        thermostat: nestAcc ? readThermostat(nestAcc) : thermostat,
        rooms: rooms.map((r) => ({
          id: r.id,
          name: r.name,
          temp: r.temp,
          source: r.source,
          airco: r.aircoAcc ? readAirco(r.aircoAcc) : r.airco,
          managed: this.memory.aircoOn[r.id] || null,
          overrideUntil: this.memory.overrides[r.id] || null,
          rate: this.memory.rates[r.id] ?? null,
        })),
      };
      this.lastError = null;

      this.storage.appendHistory({
        t: nowMs,
        mode: decision.mode,
        target: decision.target,
        nest: { temp: thermostat.temp, target: thermostat.target, heating: thermostat.heating },
        outdoor,
        eco: this.economics ? { e: this.economics.electricity, g: this.economics.gas, c: this.economics.choice } : null,
        rooms: Object.fromEntries(rooms.map((r) => [r.id, {
          temp: r.temp,
          airco: this.memory.aircoOn[r.id] || (r.airco.mode !== 'off' ? r.airco.mode : null),
        }])),
      }, now);
      this.persist();
    } catch (err) {
      this.lastError = { t: nowMs, message: err.message };
      this.log.error?.(`[klimaat] ${err.message}`);
    }
  }

  // Leest aanwezigheid en Eco. Zet de Nest op Eco als niemand thuis is,
  // en weer uit Eco als er iemand thuiskomt (alleen als de app hem op Eco zette).
  async checkPresence(accessories) {
    const cfg = this.config.away || {};
    const sensors = (cfg.presenceSensors || []).map((n) => findService(accessories, n, PRESENCE_TYPES));
    const ecoAcc = cfg.ecoSwitch ? findService(accessories, cfg.ecoSwitch, ECO_TYPES) : null;
    let eco = ecoAcc ? ecoAcc.values?.On === true || ecoAcc.values?.On === 1 : null;

    const first = evaluatePresence({ sensors, eco });
    if (this.memory.disabled) {
      // App staat uit: alleen lezen, niets schakelen.
    } else if (ecoAcc && first.nobodyHome && !eco) {
      await this.write(ecoAcc, 'On', true, 'Niemand thuis: Nest naar Eco');
      this.memory.ecoByApp = true;
      eco = true;
    } else if (ecoAcc && !first.nobodyHome && eco && this.memory.ecoByApp && sensors.length) {
      await this.write(ecoAcc, 'On', false, 'Iemand thuis: Nest uit Eco');
      this.memory.ecoByApp = false;
      eco = false;
    } else if (ecoAcc && !eco) {
      this.memory.ecoByApp = false;
    }
    const result = evaluatePresence({ sensors, eco });
    // Afwezig-knop gaat vanzelf uit zodra iemand thuiskomt: de sensor springt
    // van "niemand" naar "iemand". Een ontbrekende sensor telt niet als thuiskomst.
    if (sensors.length && !result.missing) {
      if (this.memory.lastNobodyHome === true && !result.nobodyHome && this.memory.away) {
        this.memory.away = false;
        this.event('Iemand thuis: afwezig-knop gaat vanzelf uit');
      }
      this.memory.lastNobodyHome = result.nobodyHome;
    }
    if (this.presence && this.presence.away !== result.away) {
      this.event(result.away ? `Afwezig. ${result.reason}` : 'Weer iemand thuis');
    }
    return result;
  }

  // Heeft iemand een airco die wij aanstuurden met de hand uitgezet of omgezet?
  // Dan krijgt die kamer een pauze, zodat de app niet gaat "vechten".
  detectManualChanges(rooms, nowMs) {
    for (const r of rooms) {
      const ours = this.memory.aircoOn[r.id];
      if (!ours || !r.airco.available) continue;
      const recent = nowMs - (this.memory.lastWrite[r.id] || 0) < 2 * 60000;
      if (!recent && r.airco.mode !== ours) {
        this.memory.aircoOn[r.id] = null;
        this.memory.overrides[r.id] = nowMs + MANUAL_OVERRIDE_MINUTES * 60000;
        this.event(`${r.name}: airco met de hand aangepast, automaat pauzeert ${MANUAL_OVERRIDE_MINUTES / 60} uur`);
      }
    }
  }

  async write(acc, type, value, message) {
    await this.client.setCharacteristic(acc.uniqueId, type, value);
    acc.values = { ...(acc.values || {}), [type]: value };
    if (message) this.event(message);
  }

  // ---- Bediening vanuit de web-app ----

  updateSettings(patch) {
    const next = { ...this.settings };
    if (patch.schedule !== undefined) next.schedule = validateSchedule(patch.schedule);
    if (patch.strategy !== undefined) {
      if (!STRATEGIES[patch.strategy]) throw new Error('Onbekende strategie');
      if (patch.strategy === 'slim' && !this.pricesEnabled) throw new Error('Zet eerst prices.enabled aan in config.json');
      next.strategy = patch.strategy;
    }
    if (patch.setbackTemperature !== undefined) {
      const t = Number(patch.setbackTemperature);
      if (!(t >= 5 && t <= 25)) throw new Error('Nachttemperatuur moet tussen 5 en 25 liggen');
      next.setbackTemperature = t;
    }
    if (patch.cooling !== undefined) {
      next.cooling = {
        enabled: Boolean(patch.cooling.enabled),
        margin: Number(patch.cooling.margin ?? next.cooling.margin) || 1.5,
      };
    }
    this.settings = next;
    this.persist();
    this.event('Instellingen aangepast');
  }

  setOverride(roomId, minutes) {
    const ids = roomId === 'all' ? (this.config.rooms || []).map((r) => r.id) : [roomId];
    const nowMs = this.clock().getTime();
    for (const id of ids) {
      if (!(this.config.rooms || []).some((r) => r.id === id)) throw new Error('Onbekende kamer');
      if (minutes > 0) this.memory.overrides[id] = nowMs + minutes * 60000;
      else delete this.memory.overrides[id];
    }
    this.persist();
  }

  setAway(away) {
    this.memory.away = Boolean(away);
    this.persist();
    this.event(away ? 'Afwezig-stand aan' : 'Afwezig-stand uit');
  }

  setEnabled(enabled) {
    this.memory.disabled = !enabled;
    this.persist();
    this.event(enabled ? 'App weer aan' : 'App uit. Je bedient de Nest en de airco\'s nu zelf.');
  }

  status() {
    return {
      ...(this.lastStatus || {}),
      error: this.lastError,
      settings: this.settings,
      economics: this.economics,
      pricesEnabled: this.pricesEnabled,
      priceForecast: this.prices ? this.prices.upcoming(this.clock()) : [],
      strategies: Object.fromEntries(Object.entries(STRATEGIES)
        .filter(([k]) => k !== 'slim' || this.pricesEnabled)
        .map(([k, v]) => [k, v.label])),
      away: this.memory.away,
      enabled: !this.memory.disabled,
      presence: this.presence || null,
      events: this.events,
      timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
      serverTime: this.clock().getTime(),
    };
  }
}

function fmtCt(euro) {
  return `${(euro * 100).toFixed(1)} ct`;
}
