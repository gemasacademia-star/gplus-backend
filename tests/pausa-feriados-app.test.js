import test from 'node:test';
import assert from 'node:assert/strict';

import { sumarDiasSinFeriados } from '../src/shared/utils/feriado.util.js';
import { corteCicloAbierto } from '../src/shared/utils/ciclo.util.js';
import { asistenciaService } from '../src/features/asistencia/asistencia.service.js';
import { exigirInicioTrasUltimaClase } from '../src/features/cuenta_por_cobrar/cuentas_por_cobrar.service.js';
import { ApiError } from '../src/shared/utils/error.util.js';

// =================================================================
// 🎉 G-27: pausa navideña (21/12/2026 – 03/01/2027) cargada como feriados.
// =================================================================

const dbDate = (iso) => new Date(`${iso}T00:00:00.000Z`);
const mediodiaLocal = (iso) => new Date(`${iso}T12:00:00`);
const iso = (d) => d.toISOString().slice(0, 10);

const diasPausa = () => {
  const out = [];
  for (let d = dbDate('2026-12-21'); d <= dbDate('2027-01-03'); d = new Date(d.getTime() + 86400000)) {
    out.push({ fecha: d, descripcion: 'Pausa navideña (G-27)', activo: true });
  }
  return out;
};
const indiceDe = (filas) => ({
  exactos: new Map(filas.map((f) => [iso(f.fecha), f])),
  recurrentes: new Map(),
});

// ------------------------------------------------- vigencia del ticket

test('sumarDiasSinFeriados: sin feriados es falta + 60', () => {
  assert.equal(iso(sumarDiasSinFeriados(dbDate('2026-11-01'), 60, indiceDe([]))), '2026-12-31');
});

test('sumarDiasSinFeriados: la pausa entera alarga la vigencia 14 días', () => {
  // 01/12 + 60 = 30/01, y los 14 días de la pausa caen dentro: 13/02.
  assert.equal(iso(sumarDiasSinFeriados(dbDate('2026-12-01'), 60, indiceDe(diasPausa()))), '2027-02-13');
});

test('sumarDiasSinFeriados: solo cuentan los feriados que caen antes del vencimiento', () => {
  // 25/10 + 60 = 24/12: los 4 días de pausa (21–24/12) no cuentan, y esos 4 días
  // se cuentan recién después del 03/01: vence el 07/01.
  assert.equal(iso(sumarDiasSinFeriados(dbDate('2026-10-25'), 60, indiceDe(diasPausa()))), '2027-01-07');
  // El día de la falta no cuenta aunque sea feriado.
  assert.equal(iso(sumarDiasSinFeriados(dbDate('2027-01-03'), 1, indiceDe(diasPausa()))), '2027-01-04');
});

// ------------------------------------------------- corte del ciclo abierto

test('corteCicloAbierto: toma fecha_inscripcion + 29 cuando la pausa la corrió', () => {
  // Link del 07/12 (mes del Balance: diciembre), fecha_inscripcion corrida al 21/12.
  assert.equal(iso(corteCicloAbierto(dbDate('2026-12-07'), mediodiaLocal('2026-12-21'))), '2027-01-19');
});

test('corteCicloAbierto: no acorta un link que arranca después de fecha_inscripcion', () => {
  assert.equal(iso(corteCicloAbierto(dbDate('2027-01-10'), mediodiaLocal('2026-12-10'))), '2027-02-08');
  assert.equal(iso(corteCicloAbierto(dbDate('2026-12-07'), null)), '2027-01-05');
});

// ------------------------------------------------- generarClasesFuturas

const crearTx = (feriados) => {
  const registro = { createMany: [], updates: [] };
  const tx = {
    inscripciones: {
      findUnique: async () => ({ fecha_inscripcion: mediodiaLocal('2026-12-15') }),
      update: async (args) => registro.updates.push(args),
    },
    registros_asistencia: {
      createMany: async (args) => {
        registro.createMany.push(args);
        return { count: args.data.length };
      },
    },
    recuperaciones: { findMany: async () => [] },
    feriados: { findMany: async () => feriados },
  };
  return { tx, registro };
};

const params = {
  inscripcion_id: 100,
  dia_semana: 2, // martes
  usuario_admin_id: 1,
  coordinador_id: 5,
  fecha_inicio: mediodiaLocal('2026-12-15'),
  tipo_inscripcion: 'REGULAR',
  alumno_id: 42,
  hora_inicio: new Date('1970-01-01T19:00:00.000Z'),
};

test('generarClasesFuturas: sin feriados genera lo mismo que antes y no corre el ciclo', async () => {
  const { tx, registro } = crearTx([]);
  const total = await asistenciaService.generarClasesFuturas(tx, params);

  assert.equal(total, 5);
  assert.deepEqual(
    registro.createMany[0].data.map((d) => iso(d.fecha)),
    ['2026-12-15', '2026-12-22', '2026-12-29', '2027-01-05', '2027-01-12']
  );
  assert.equal(registro.updates.length, 0);
});

test('generarClasesFuturas: salta la pausa sin perder clases y corre fecha_inscripcion 14 días', async () => {
  const { tx, registro } = crearTx(diasPausa());
  const total = await asistenciaService.generarClasesFuturas(tx, params);

  assert.equal(total, 5, 'el alumno recibe las mismas clases');
  assert.deepEqual(
    registro.createMany[0].data.map((d) => iso(d.fecha)),
    ['2026-12-15', '2027-01-05', '2027-01-12', '2027-01-19', '2027-01-26']
  );
  assert.equal(registro.updates.length, 1);
  assert.equal(iso(registro.updates[0].data.fecha_inscripcion), '2026-12-29');
});

test('generarClasesFuturas: el dryRun (validarChoquesCiclo) no corre fecha_inscripcion', async () => {
  const { tx, registro } = crearTx(diasPausa());
  const total = await asistenciaService.validarChoquesCiclo(tx, params);
  assert.equal(total, 5);
  assert.equal(registro.createMany.length, 0);
  assert.equal(registro.updates.length, 0);
});

// ------------------------------------------------- guardia de renovación

const txConUltimaClase = (fechaISO) => ({
  registros_asistencia: { findFirst: async () => (fechaISO ? { fecha: dbDate(fechaISO) } : null) },
});

test('exigirInicioTrasUltimaClase: 409 con mensaje claro si el inicio no es posterior', async () => {
  await assert.rejects(exigirInicioTrasUltimaClase(txConUltimaClase('2027-01-26'), [1], '2027-01-26'), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.statusCode, 409);
    assert.match(e.message, /26\/01\/2027/);
    return true;
  });
});

test('exigirInicioTrasUltimaClase: deja pasar un inicio posterior o un paquete sin clases', async () => {
  await exigirInicioTrasUltimaClase(txConUltimaClase('2027-01-26'), [1], '2027-01-27');
  await exigirInicioTrasUltimaClase(txConUltimaClase(null), [1], '2027-01-01');
});
