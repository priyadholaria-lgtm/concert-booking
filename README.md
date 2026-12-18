# Concert Seat Booking

A booking service where people see free seats, hold them for a few minutes, and pay. Holds expire by themselves, many people can fight for the same seat at once, and every seat is sold to at most one person.

- Design note for 50,000 seats / 500,000 people: [DESIGN.md](DESIGN.md)
- Stack: Node.js 18+ only, **no dependencies, no install step**.

## Run it

```bash
npm start            # http://localhost:3000
HOLD_SECONDS=60 npm start   # shorter hold to see expiry quickly
npm test             # 10 tests
npm run loadtest     # 500,000 simulated users, 50,000 seats, checks no seat sold twice
```

## How to use the page
1. Enter your name and tap up to 6 free seats, then **Hold seats**.
2. A countdown shows how long the seats are yours. Press **Pay now** before it hits 0:00.
3. If the timer ends, the seats go back on sale and you are not charged. **Release seats** gives them back early.
4. Tick "make this payment fail" to see a declined card: the seats stay held until the timer ends and you can retry.

## API
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/shows` | Shows with seat counts |
| GET | `/api/shows/:id/seats` | Every seat: `AVAILABLE`, `HELD`, `SOLD` |
| POST | `/api/holds` | `{showId, seatIds, customer}` → hold (409 if any seat is taken) |
| GET | `/api/holds/:id` | Hold status and seconds left |
| POST | `/api/holds/:id/pay` | `{paymentToken}` → order (idempotent; 410 if expired; 402 if declined) |
| DELETE | `/api/holds/:id` | Release seats |
| GET | `/api/orders/:id` | Order |

## Layout
- `src/booking.js`: all booking rules (holds, expiry, payment lock, orders)
- `src/payment.js`: mock payment gateway (`tok_fail` = declined)
- `server.js`: HTTP API + static page
- `public/index.html`: UI
- `test/`, `scripts/loadtest.js`: correctness and scale checks

## Known limits (on purpose)
State is in memory for one process, so a restart clears it. DESIGN.md explains the move to Redis/Postgres for real scale; the booking rules do not change.
