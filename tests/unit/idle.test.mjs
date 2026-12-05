import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdleWatcher, freePlanNotice } from '../../js/core/idle.js';
import { nextUnread, groupSeries } from '../../js/core/library.js';

const MIN = 60_000;
function setup(o = {}) {
  let t = 0;
  const log = [];
  let busy = false;
  const w = createIdleWatcher({
    timeoutMs: 15 * MIN, warnMs: MIN, now: () => t, isBusy: () => busy,
    onWarn: (s) => log.push(`warn ${s}`), onActive: () => log.push('active'), onTimeout: () => log.push('timeout'), ...o,
  });
  return { w, log, go: (ms) => { t += ms; w.tick(); }, setBusy: (b) => { busy = b; }, at: () => t };
}

test('inactividad: aviso 60 s antes y cierre a los 15 min sin actividad', () => {
  const { log, go } = setup();
  go(13 * MIN + 59_000);
  assert.deepEqual(log, [], 'antes del aviso no pasa nada');
  go(1000);
  assert.deepEqual(log, ['warn 60']);
  go(30_000);
  assert.equal(log.at(-1), 'warn 30');
  go(30_000);
  assert.equal(log.at(-1), 'timeout');
  const n = log.length;
  go(MIN);
  assert.equal(log.length, n, 'el cierre ocurre una sola vez');
});

test('inactividad: cualquier actividad (o "Seguir conectado") quita el aviso y reinicia la cuenta', () => {
  const { w, log, go, at } = setup();
  go(14 * MIN + 10_000);
  assert.equal(log.at(-1), 'warn 50');
  w.touch(at());
  assert.equal(log.at(-1), 'active');
  go(14 * MIN);
  assert.ok(!log.includes('timeout'));
  go(MIN);
  assert.equal(log.at(-1), 'timeout');
});

test('inactividad: una subida en curso no se interrumpe; la cuenta empieza al terminar', () => {
  const { log, go, setBusy } = setup();
  setBusy(true);
  go(40 * MIN);
  assert.deepEqual(log, []);
  setBusy(false);
  go(14 * MIN);
  assert.equal(log.at(-1), 'warn 60');
  go(MIN);
  assert.equal(log.at(-1), 'timeout');
});

test('inactividad: tiempos no válidos se rechazan', () => {
  assert.throws(() => createIdleWatcher({ timeoutMs: 1000, warnMs: 1000 }));
  assert.throws(() => createIdleWatcher({ timeoutMs: 0, warnMs: 0 }));
});

test('aviso del fin del plan gratuito: sólo entre el 1 de mayo y el 2 de junio de 2027', () => {
  const cfg = { end: '2027-06-02', warnFrom: '2027-05-01' };
  const d = (s) => Date.parse(`${s}T12:00:00`);
  assert.equal(freePlanNotice(cfg, d('2027-04-30')), null);
  const may = freePlanNotice(cfg, d('2027-05-01'));
  assert.equal(may.daysLeft, 32); assert.equal(may.urgent, false); assert.match(may.endLabel, /2 de junio de 2027/);
  const last = freePlanNotice(cfg, d('2027-05-30'));
  assert.equal(last.daysLeft, 3); assert.equal(last.urgent, true);
  assert.equal(freePlanNotice(cfg, d('2027-06-02')), null, 'después del fin (si la página funciona, ya es de pago)');
  assert.equal(freePlanNotice({ end: null, warnFrom: '2027-05-01' }, d('2027-05-10')), null, 'end: null lo desactiva');
});

test('siguiente tomo: el primero sin leer en orden; null si está todo leído', () => {
  const v = (id, n, readAt = null) => ({ id, series: 'S', volumeNumber: n, fileName: `S ${n}.pdf`, size: 1, readAt });
  const [s] = groupSeries([v('c', 3), v('a', 1, 5), v('b', 2), v('d', 10)]);
  assert.equal(nextUnread(s).id, 'b');
  const [all] = groupSeries([v('a', 1, 5), v('b', 2, 6)]);
  assert.equal(nextUnread(all), null);
});
