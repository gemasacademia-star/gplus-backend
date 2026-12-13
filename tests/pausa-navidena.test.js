import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planificarReposiciones,
  calcularCorrimiento,
  corrimientoPorPaquete,
  enPausa,
  dbDate,
} from '../prisma/scripts/pausa-navidena-2026.js';

test('reposiciones: mismo día de semana, saltan la pausa y arrancan el 04/01 o después', () => {
  // Martes; clases movidas 22/12 y 29/12; última clase vigente 15/12.
  const fechas = planificarReposiciones({ despuesDe: '2026-12-29', diaSemana: 2, cantidad: 2 });
  assert.deepEqual(fechas, ['2027-01-05', '2027-01-12']);
  assert.ok(fechas.every((f) => !enPausa(f) && dbDate(f).getUTCDay() === 2));
});

test('reposiciones: saltan días ocupados y feriados', () => {
  const fechas = planificarReposiciones({
    despuesDe: '2026-12-29',
    diaSemana: 2,
    cantidad: 2,
    ocupadas: new Set(['2027-01-05']),
    esFeriado: (c) => c === '2027-01-12',
  });
  assert.deepEqual(fechas, ['2027-01-19', '2027-01-26']);
});

test('reposiciones: domingo con dia_semana 0 y 7, y la clase del 08/12 (martes)', () => {
  assert.deepEqual(planificarReposiciones({ despuesDe: '2026-12-27', diaSemana: 0, cantidad: 1 }), ['2027-01-10']);
  assert.deepEqual(planificarReposiciones({ despuesDe: '2026-12-27', diaSemana: 7, cantidad: 1 }), ['2027-01-10']);
  // Ciclo que termina el 15/12: la reposición del 08/12 va al martes siguiente.
  assert.deepEqual(planificarReposiciones({ despuesDe: '2026-12-15', diaSemana: 2, cantidad: 1 }), ['2027-01-05']);
});

test('corrimiento: el ciclo se congela los días de la pausa que cubre', () => {
  // Ciclo 01/12 -> 30/12: cubre del 21/12 al 30/12 = 10 días.
  assert.equal(calcularCorrimiento({ inicio: '2026-12-01', ultimaReposicion: null }), 10);
  // Ciclo 15/12 -> 13/01: cubre los 14 días.
  assert.equal(calcularCorrimiento({ inicio: '2026-12-15', ultimaReposicion: null }), 14);
  // Ciclo que termina antes de la pausa: 0.
  assert.equal(calcularCorrimiento({ inicio: '2026-11-15', ultimaReposicion: null }), 0);
});

test('corrimiento: nunca deja una reposición después del corte', () => {
  // Ciclo 01/12 (corte 30/12) con reposición el 12/01: +13 > 10 de solape.
  const dias = calcularCorrimiento({ inicio: '2026-12-01', ultimaReposicion: '2027-01-12' });
  assert.equal(dias, 13);
  // Ciclo 11/11 (corte 10/12) con la clase del 08/12 repuesta el 05/01.
  assert.equal(calcularCorrimiento({ inicio: '2026-11-11', ultimaReposicion: '2027-01-05' }), 26);
});

test('corrimiento por paquete: el mayor para todas sus inscripciones', () => {
  const m = corrimientoPorPaquete([
    { paquete: 'g1', dias: 10 },
    { paquete: 'g1', dias: 13 },
    { paquete: 'g2', dias: 0 },
  ]);
  assert.equal(m.get('g1'), 13);
  assert.equal(m.get('g2'), 0);
});
