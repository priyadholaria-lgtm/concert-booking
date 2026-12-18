'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { BookingService, BookingError } = require('./src/booking');
const { MockPayment } = require('./src/payment');

function createApp(service) {
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = req => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new BookingError('bad_json', 'Invalid JSON.', 400)); } });
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      if (p.startsWith('/api/')) {
        let m;
        if (req.method === 'GET' && p === '/api/shows') return send(res, 200, service.listShows());
        if (req.method === 'GET' && (m = p.match(/^\/api\/shows\/([^/]+)\/seats$/))) return send(res, 200, service.getSeats(m[1]));
        if (req.method === 'POST' && p === '/api/holds') {
          const b = await readJson(req);
          return send(res, 201, service.holdSeats(b.showId, b.seatIds, b.customer));
        }
        if (req.method === 'GET' && (m = p.match(/^\/api\/holds\/([^/]+)$/))) return send(res, 200, service.getHold(m[1]));
        if (req.method === 'DELETE' && (m = p.match(/^\/api\/holds\/([^/]+)$/))) return send(res, 200, service.release(m[1]));
        if (req.method === 'POST' && (m = p.match(/^\/api\/holds\/([^/]+)\/pay$/))) {
          const b = await readJson(req);
          return send(res, 200, await service.pay(m[1], b.paymentToken));
        }
        if (req.method === 'GET' && (m = p.match(/^\/api\/orders\/([^/]+)$/))) return send(res, 200, service.getOrder(m[1]));
        throw new BookingError('not_found', 'Unknown endpoint.', 404);
      }
      // static files
      const file = path.join(__dirname, 'public', p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (e instanceof BookingError) return send(res, e.status, { error: e.code, message: e.message, ...e.extra });
      console.error(e);
      send(res, 500, { error: 'server_error', message: 'Something went wrong. Try again.' });
    }
  });
}

if (require.main === module) {
  const service = new BookingService({
    payment: new MockPayment(),
    holdTtlMs: Number(process.env.HOLD_SECONDS || 300) * 1000,
  });
  service.createShow({ id: 'main-show', name: 'Aurora Live: World Tour', rows: 10, seatsPerRow: 16, price: 2500 });
  // keeps expiry visible to clients even when nobody calls the API
  setInterval(() => service.sweep(), 1000).unref();
  const port = process.env.PORT || 3000;
  createApp(service).listen(port, () => console.log(`Concert booking running at http://localhost:${port}`));
}

module.exports = { createApp };
