import test from 'node:test';
import assert from 'node:assert/strict';

import { exigirTopeCicloDeLaFalta } from '../src/features/recuperaciones/recuperacion.service.js';
import { ApiError } from '../src/shared/utils/error.util.js';

const d = (s) => new Date(`${s}T00:00:00Z`);

// Cliente falso que aplica sobre filas en memoria los mismos filtros que la función manda a Prisma.
const crearDb = (links, tickets) => ({
  inscripciones_deudas_link: {
    findFirst: async ({ where }) => {
      const f = where.fecha_inicio_ciclo.lte;
      const candidatos = links
        .filter((l) => l.fecha_inicio_ciclo <= f && (l.fecha_fin_ciclo === null || l.fecha_fin_ciclo >= f))
        .sort((a, b) => b.fecha_inicio_ciclo - a.fecha_inicio_ciclo);
      return candidatos[0] ?? null;
    },
    count: async ({ where }) => links.filter((l) => l.cuenta_id === where.cuenta_id).length,
  },
  recuperaciones: {
    count: async ({ where }) => {
      const { gte, lte } = where.fecha_falta;
      return tickets.filter(
        (t) =>
          !t.es_por_lesion &&
          where.estado.in.includes(t.estado) &&
          t.fecha_falta >= gte &&
          (lte === undefined || t.fecha_falta <= lte)
      ).length;
    },
  },
});

// Plan de 2 horarios con dos ciclos, como Noni (307): sep-oct y noviembre.
const links = [
  { cuenta_id: 1, fecha_inicio_ciclo: d('2026-09-26'), fecha_fin_ciclo: d('2026-10-26') },
  { cuenta_id: 1, fecha_inicio_ciclo: d('2026-09-26'), fecha_fin_ciclo: d('2026-10-26') },
  { cuenta_id: 2, fecha_inicio_ciclo: d('2026-11-01'), fecha_fin_ciclo: d('2026-11-30') },
  { cuenta_id: 2, fecha_inicio_ciclo: d('2026-11-01'), fecha_fin_ciclo: d('2026-11-30') },
];
const ticket = (fecha, estado = 'PROGRAMADA', es_por_lesion = false) => ({ fecha_falta: d(fecha), estado, es_por_lesion });

test('entre ciclos: dentro del tope del ciclo de la falta pasa', async () => {
  const db = crearDb(links, [ticket('2026-11-08')]);
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(db, 307, d('2026-11-28')));
});

test('entre ciclos: excediendo el tope del ciclo de la falta da 400', async () => {
  const db = crearDb(links, [ticket('2026-11-08'), ticket('2026-11-28', 'COMPLETADA_PRESENTE')]);
  await assert.rejects(exigirTopeCicloDeLaFalta(db, 307, d('2026-11-20')), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.statusCode, 400);
    assert.match(e.message, /límite de 2/);
    return true;
  });
});

test('entre ciclos: las del ciclo siguiente no gastan el tope del anterior (caso Noni)', async () => {
  const db = crearDb(links, [ticket('2026-11-08'), ticket('2026-11-28')]);
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(db, 307, d('2026-10-24')));
});

test('entre ciclos: los tickets por lesión y los pendientes no cuentan', async () => {
  const db = crearDb(links, [ticket('2026-11-08', 'PROGRAMADA', true), ticket('2026-11-15', 'PENDIENTE')]);
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(db, 307, d('2026-11-28')));
});

test('entre ciclos: un tramo viejo sin cerrar no le gana al ciclo real (caso Greysi)', async () => {
  const conTramoAbierto = [
    { cuenta_id: 9, fecha_inicio_ciclo: d('2026-06-23'), fecha_fin_ciclo: null },
    ...links,
  ];
  // Contra el tramo abierto del 23/06 contaría las 2 de octubre; contra noviembre no hay ninguna.
  const db = crearDb(conTramoAbierto, [ticket('2026-10-03'), ticket('2026-10-10')]);
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(db, 717, d('2026-11-28')));
});

test('entre ciclos: plan de 4 horarios tiene tope 4', async () => {
  const cuatro = Array.from({ length: 4 }, () => ({ cuenta_id: 5, fecha_inicio_ciclo: d('2026-11-01'), fecha_fin_ciclo: null }));
  const usadas = ['2026-11-02', '2026-11-03', '2026-11-04'].map((f) => ticket(f));
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(crearDb(cuatro, usadas), 1, d('2026-11-09')));
  await assert.rejects(exigirTopeCicloDeLaFalta(crearDb(cuatro, [...usadas, ticket('2026-11-05')]), 1, d('2026-11-09')), ApiError);
});

test('falta fuera de todo ciclo (ticket manual): sin tope, como antes', async () => {
  const db = crearDb(links, [ticket('2026-12-01'), ticket('2026-12-02'), ticket('2026-12-03')]);
  await assert.doesNotReject(exigirTopeCicloDeLaFalta(db, 875, d('2026-12-10')));
});
