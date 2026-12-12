'use strict';

// A fall to less than this share of the last value looks like a period reset; a smaller fall is noise.
const RESET_FRACTION = 0.5;
// A suspected reset must still be there this long (and be seen in a later reading) before it is believed.
const CONFIRM_MS = 60 * 1000;
// A confirmed reset is undone if the old level returns within this time (the reset was a false alarm).
const RESTORE_MS = 10 * 60 * 1000;
// Resets from a last value below this are never undone: a real reset cannot be told from the old level then.
const RESTORE_MIN_KWH = 5;
const MAX_EVENTS = 20;

/**
 * Turns SolarAssistant's period-to-date kWh values into an ever-increasing total.
 *
 * SolarAssistant's kWh topics reset daily/weekly/monthly (the unit's own "Reset
 * energy totals" setting), but Homey's Energy dashboard works from the difference
 * between meter_power readings and expects a counter that only ever grows.
 *
 * A reading that falls is NOT trusted at once. Taking every fall as a reset adds the
 * whole period value again when the correct value returns, so one bad reading (a 0, an
 * older value, a small dip) made the total jump by a week of energy:
 *   - a small fall (less than half) is ignored;
 *   - a large fall is only a suspected reset. The total is left alone, and the reset is
 *     believed once a reading at least a minute later is still low;
 *   - if the old level returns first, it was a glitch and nothing was added;
 *   - a reset believed in error is undone if the old level returns within ten minutes.
 *
 * State is a plain object ({ [key]: { last, sum, pending?, prior? } }) so it can be stored
 * in the device store and survive restarts. Older state ({ last, sum }) works unchanged.
 */
class EnergyAccumulator {

  constructor(state) {
    this.state = state && typeof state === 'object' ? state : {};
    this.dirty = false;
    this.events = [];
    this._lastEvent = {};
  }

  /** Things worth telling the user about (ignored dips, glitches, resets), oldest first. */
  takeEvents() {
    const events = this.events;
    this.events = [];
    return events;
  }

  _event(key, type, details, now) {
    // A dip that repeats on every reading is reported once.
    if (type === 'ignored_dip') {
      if (this._lastEvent[key] === details.value) return;
      this._lastEvent[key] = details.value;
    } else {
      delete this._lastEvent[key];
    }
    this.events.push({ at: now, key, type, ...details });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }

  /**
   * Feed a raw reading, get the accumulated total back.
   * Returns null when there is nothing to report yet (an unusable first reading).
   */
  update(key, rawValue, now = Date.now()) {
    const current = this.state[key];

    if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || rawValue < 0) {
      return current ? current.sum : null;
    }

    if (!current) {
      // First reading ever: start counting from here.
      this.state[key] = { last: rawValue, sum: rawValue };
      this.dirty = true;
      return rawValue;
    }

    const entry = current;
    const before = JSON.stringify(entry);

    if (rawValue >= entry.last) {
      this._rising(key, entry, rawValue, now);
    } else if (rawValue >= entry.last * RESET_FRACTION) {
      // A small fall: the total and the last value stay as they were.
      this._event(key, 'ignored_dip', { last: entry.last, value: rawValue }, now);
    } else {
      this._falling(key, entry, rawValue, now);
    }

    if (JSON.stringify(entry) !== before) this.dirty = true;
    return entry.sum;
  }

  _rising(key, entry, rawValue, now) {
    if (entry.pending) {
      // The old level is back before the reset was believed: it was only a glitch.
      this._event(key, 'glitch_discarded', { last: entry.last, value: entry.pending.value }, now);
      delete entry.pending;
    }

    if (entry.prior) {
      const age = now - entry.prior.at;
      if (age <= RESTORE_MS && rawValue >= entry.prior.last) {
        // The reset was believed too early: the old period is still running.
        this._event(key, 'reset_undone', { last: entry.prior.last, value: rawValue }, now);
        entry.sum = entry.prior.sum + (rawValue - entry.prior.last);
        entry.last = rawValue;
        delete entry.prior;
        return;
      }
      if (age > RESTORE_MS) delete entry.prior;
    }

    entry.sum += (rawValue - entry.last);
    entry.last = rawValue;
  }

  _falling(key, entry, rawValue, now) {
    if (!entry.pending || rawValue < entry.pending.value) {
      // First low reading (or lower than before): wait for the next one.
      entry.pending = { value: rawValue, since: now };
      return;
    }

    if (now - entry.pending.since < CONFIRM_MS) return;

    // Still low a minute later: a real reset. Add what was collected since it.
    this._event(key, 'reset_confirmed', { last: entry.last, value: rawValue }, now);
    entry.prior = entry.last >= RESTORE_MIN_KWH ? { last: entry.last, sum: entry.sum, at: now } : undefined;
    if (!entry.prior) delete entry.prior;
    entry.sum += rawValue;
    entry.last = rawValue;
    delete entry.pending;
  }

  /** Set the total by hand (to correct a counter that has been inflated). */
  setTotal(key, total, now = Date.now()) {
    const entry = this.state[key] || { last: 0, sum: 0 };
    entry.sum = total;
    delete entry.pending;
    delete entry.prior;
    this.state[key] = entry;
    this._event(key, 'set_by_user', { last: entry.last, value: total }, now);
    this.dirty = true;
    return total;
  }

}

module.exports = EnergyAccumulator;
