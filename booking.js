'use strict';
const crypto = require('crypto');

class BookingError extends Error {
  constructor(code, message, status, extra = {}) {
    super(message);
    this.code = code; this.status = status; this.extra = extra;
  }
}

const AVAILABLE = 'AVAILABLE', HELD = 'HELD', SOLD = 'SOLD';

/**
 * Core booking rules. All state changes that decide "who gets the seat" happen in
 * synchronous code (no `await` between check and write), so on one Node process
 * they are atomic. See DESIGN.md for how this moves to Redis/Postgres when scaled out.
 *
 * Hold states: HELD -> PAYING -> SOLD
 *                 \-> EXPIRED | RELEASED
 * PAYING means a charge is in flight: the sweeper must not free those seats, and the
 * customer is only charged after we have locked the hold, so nobody pays for a seat
 * they do not get.
 */
class BookingService {
  constructor({ payment, holdTtlMs = 5 * 60 * 1000, maxSeatsPerHold = 6, now = Date.now } = {}) {
    this.payment = payment;
    this.holdTtlMs = holdTtlMs;
    this.maxSeatsPerHold = maxSeatsPerHold;
    this.now = now;
    this.shows = new Map();
    this.holds = new Map();
    this.orders = new Map();
    this.queue = []; this.qHead = 0; // holds in creation order == expiry order (same TTL)
  }

  createShow({ id, name, rows, seatsPerRow, price }) {
    const seats = new Map();
    for (let r = 0; r < rows; r++) {
      const label = rowLabel(r);
      for (let n = 1; n <= seatsPerRow; n++) seats.set(label + n, { status: AVAILABLE, holdId: null });
    }
    const show = { id, name, rows, seatsPerRow, price, seats };
    this.shows.set(id, show);
    return show;
  }

  listShows() {
    this.sweep();
    return [...this.shows.values()].map(s => ({ id: s.id, name: s.name, price: s.price, ...this._counts(s) }));
  }

  getSeats(showId) {
    this.sweep();
    const show = this._show(showId);
    const seats = [];
    for (const [id, s] of show.seats) seats.push({ id, status: s.status });
    return { show: { id: show.id, name: show.name, price: show.price, rows: show.rows, seatsPerRow: show.seatsPerRow },
             counts: this._counts(show), seats };
  }

  /** Hold seats, all or nothing. */
  holdSeats(showId, seatIds, customer) {
    this.sweep();
    const show = this._show(showId);
    if (!customer || typeof customer !== 'string' || !customer.trim())
      throw new BookingError('customer_required', 'Enter your name to hold seats.', 400);
    if (!Array.isArray(seatIds) || seatIds.length === 0)
      throw new BookingError('no_seats', 'Pick at least one seat.', 400);
    const unique = [...new Set(seatIds)];
    if (unique.length > this.maxSeatsPerHold)
      throw new BookingError('too_many_seats', `You can hold at most ${this.maxSeatsPerHold} seats at a time.`, 400);
    const unknown = unique.filter(id => !show.seats.has(id));
    if (unknown.length) throw new BookingError('unknown_seat', 'Some seats do not exist.', 400, { seats: unknown });

    const taken = unique.filter(id => show.seats.get(id).status !== AVAILABLE);
    if (taken.length)
      throw new BookingError('seat_unavailable', 'Some seats were just taken. Pick other seats.', 409, { seats: taken });

    const hold = {
      id: crypto.randomUUID(), showId, seatIds: unique, customer: customer.trim(),
      status: HELD, createdAt: this.now(), expiresAt: this.now() + this.holdTtlMs,
      amount: unique.length * show.price, orderId: null,
    };
    for (const id of unique) { const s = show.seats.get(id); s.status = HELD; s.holdId = hold.id; }
    this.holds.set(hold.id, hold);
    this.queue.push(hold);
    return this._holdView(hold);
  }

  getHold(holdId) {
    this.sweep();
    return this._holdView(this._hold(holdId));
  }

  release(holdId) {
    this.sweep();
    const hold = this._hold(holdId);
    if (hold.status === HELD) this._free(hold, 'RELEASED');
    else if (hold.status === 'PAYING') throw new BookingError('payment_in_progress', 'Payment is in progress.', 409);
    else if (hold.status === SOLD) throw new BookingError('already_paid', 'These seats are already paid for.', 409);
    return this._holdView(hold);
  }

  /** Pay for a hold. Safe to call twice: the second call returns the same order. */
  async pay(holdId, paymentToken) {
    this.sweep();
    const hold = this._hold(holdId);
    if (hold.status === SOLD) return this._orderView(this.orders.get(hold.orderId));
    if (hold.status === 'PAYING') throw new BookingError('payment_in_progress', 'Payment is already in progress.', 409);
    if (hold.status !== HELD)
      throw new BookingError('hold_expired', 'Your hold expired and the seats were released. Pick seats again. You were not charged.', 410);
    if (!paymentToken) throw new BookingError('payment_required', 'Payment details are missing.', 400);

    hold.status = 'PAYING';           // lock: no expiry, no release, no second payment
    let receipt;
    try {
      receipt = await this.payment.charge({ amount: hold.amount, token: paymentToken, reference: hold.id });
    } catch (e) {
      hold.status = HELD;             // seats stay held until the original deadline
      this.sweep();
      const stillHeld = hold.status === HELD;
      throw new BookingError('payment_failed', (e.message || 'Payment failed') + '. You were not charged.' +
        (stillHeld ? ' Try another card before your hold ends.' : ' Your hold has ended.'), 402, { holdActive: stillHeld });
    }
    // Seats cannot have changed hands while PAYING, so this commit always succeeds.
    const show = this._show(hold.showId);
    const order = { id: crypto.randomUUID(), holdId: hold.id, showId: hold.showId, customer: hold.customer,
                    seatIds: hold.seatIds, amount: hold.amount, chargeId: receipt.chargeId, paidAt: this.now() };
    for (const id of hold.seatIds) { const s = show.seats.get(id); s.status = SOLD; s.holdId = null; }
    hold.status = SOLD; hold.orderId = order.id;
    this.orders.set(order.id, order);
    return this._orderView(order);
  }

  getOrder(orderId) {
    const o = this.orders.get(orderId);
    if (!o) throw new BookingError('not_found', 'Order not found.', 404);
    return this._orderView(o);
  }

  /** Expire due holds. Cost is proportional to the number expired, not the number of holds. */
  sweep() {
    const t = this.now();
    while (this.qHead < this.queue.length) {
      const hold = this.queue[this.qHead];
      if (hold.status === HELD && hold.expiresAt > t) break;   // everything after expires later
      if (hold.status === HELD) this._free(hold, 'EXPIRED');
      else if (hold.status === 'PAYING') break; // payment in flight: keep it queued until it settles
      this.qHead++;
      if (this.qHead > 10000) { this.queue = this.queue.slice(this.qHead); this.qHead = 0; }
    }
  }

  _free(hold, status) {
    const show = this._show(hold.showId);
    for (const id of hold.seatIds) {
      const s = show.seats.get(id);
      if (s.holdId === hold.id) { s.status = AVAILABLE; s.holdId = null; }
    }
    hold.status = status;
  }
  _show(id) { const s = this.shows.get(id); if (!s) throw new BookingError('not_found', 'Show not found.', 404); return s; }
  _hold(id) { const h = this.holds.get(id); if (!h) throw new BookingError('not_found', 'Hold not found.', 404); return h; }
  _counts(show) {
    let available = 0, held = 0, sold = 0;
    for (const s of show.seats.values()) s.status === AVAILABLE ? available++ : s.status === HELD ? held++ : sold++;
    return { total: show.seats.size, available, held, sold };
  }
  _holdView(h) {
    return { id: h.id, showId: h.showId, seatIds: h.seatIds, status: h.status, amount: h.amount,
             expiresAt: h.expiresAt, secondsLeft: Math.max(0, Math.ceil((h.expiresAt - this.now()) / 1000)), orderId: h.orderId };
  }
  _orderView(o) { return { ...o }; }
}

function rowLabel(i) { // 0 -> A, 25 -> Z, 26 -> AA
  let s = ''; i++;
  while (i > 0) { s = String.fromCharCode(65 + ((i - 1) % 26)) + s; i = Math.floor((i - 1) / 26); }
  return s;
}

module.exports = { BookingService, BookingError };
