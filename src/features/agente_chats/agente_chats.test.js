import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhoneKey, formatPhonePretty, normalizeText } from '../../shared/utils/phone.util.js';
import { __armarIndice, resolverVinculo, clavesPorNombre } from './agente_chats.vinculos.js';
import { clasificarEstadoAlumno } from './agente_chats.dashboard.js';

test('normalizePhoneKey: todos los formatos del mismo móvil dan la misma clave', () => {
  const esperado = '907249324';
  for (const raw of [
    '907249324', '907 249 324', '907-249-324', '+51 907 249 324', '+51907249324',
    '51907249324', '0051 907 249 324', '(51) 907-249-324', ' 51 907249324 ',
  ]) {
    assert.equal(normalizePhoneKey(raw), esperado, `falló con "${raw}"`);
  }
});

test('normalizePhoneKey: números extranjeros conservan el código de país', () => {
  assert.equal(normalizePhoneKey('+1 631 555 1181'), '16315551181');
  assert.equal(normalizePhoneKey('16315551181'), '16315551181');
});

test('normalizePhoneKey: valores inválidos o vacíos devuelven null', () => {
  for (const raw of [null, undefined, '', '   ', 'abc', '12345', 'N/A']) {
    assert.equal(normalizePhoneKey(raw), null, `debería ser null con ${JSON.stringify(raw)}`);
  }
});

test('un móvil peruano y uno extranjero con los mismos 9 dígitos finales NO colisionan', () => {
  assert.notEqual(normalizePhoneKey('51907249324'), normalizePhoneKey('+1 907 249 324 11'));
  assert.notEqual(normalizePhoneKey('51907249324'), normalizePhoneKey('11907249324'));
});

test('formatPhonePretty', () => {
  assert.equal(formatPhonePretty('907249324'), '+51 907 249 324');
  assert.equal(formatPhonePretty('16315551181'), '+16315551181');
  assert.equal(formatPhonePretty(null), null);
});

test('normalizeText quita tildes y mayúsculas', () => {
  assert.equal(normalizeText('  María JOSÉ Peña '), 'maria jose pena');
});

const indice = __armarIndice([
  { telefono: '907 249 324', tipo: 'alumno', alumno_id: 1, nombre: 'María Pérez', activo: true },
  { telefono: '+51 955 111 222', tipo: 'contacto', alumno_id: 1, nombre: 'María Pérez', contacto: 'Rosa Pérez', relacion: 'Madre', activo: true },
  { telefono: '955111222', tipo: 'contacto', alumno_id: 2, nombre: 'Luis Soto', contacto: 'Rosa Pérez', relacion: 'Tía', activo: true },
]);

test('resolverVinculo por wa_id: alumno', () => {
  const v = resolverVinculo(indice, { claveWaId: normalizePhoneKey('51907249324') });
  assert.equal(v.origen, 'wa_id');
  assert.equal(v.coincidencias[0].alumno_id, 1);
  assert.equal(v.coincidencias[0].tipo, 'alumno');
});

test('resolverVinculo: un apoderado con 2 hijos devuelve ambas coincidencias', () => {
  const v = resolverVinculo(indice, { claveWaId: '955111222' });
  assert.deepEqual(v.coincidencias.map((c) => c.alumno_id).sort(), [1, 2]);
});

test('resolverVinculo para PE.*: usa el teléfono escrito en el chat', () => {
  const v = resolverVinculo(indice, { claveWaId: null, telefonosEnTexto: ['907249324'] });
  assert.equal(v.origen, 'texto');
  assert.equal(v.coincidencias[0].alumno_id, 1);
});

test('resolverVinculo: sin coincidencia devuelve null', () => {
  assert.equal(resolverVinculo(indice, { claveWaId: '999000111', telefonosEnTexto: ['988777666'] }), null);
  assert.equal(resolverVinculo(indice, { claveWaId: null, telefonosEnTexto: [] }), null);
});

test('clavesPorNombre: busca sin importar tildes (alumno y sus apoderados) y exige 3+ letras', () => {
  // "maria" => teléfono de María + teléfono de su mamá (apoderada de María)
  assert.deepEqual(clavesPorNombre(indice, 'maria').sort(), ['907249324', '955111222']);
  assert.deepEqual(clavesPorNombre(indice, 'rosa perez').sort(), ['955111222']);
  assert.deepEqual(clavesPorNombre(indice, 'luis').sort(), ['955111222']);
  assert.deepEqual(clavesPorNombre(indice, 'ma'), []);
});

test('clasificarEstadoAlumno: prioriza PAGADO_ACTIVO > POR_VALIDAR > PENDIENTE_PAGO > SIN_INSCRIPCION', () => {
  assert.deepEqual(
    clasificarEstadoAlumno({
      inscripciones: [{ id: 1, estado: 'ACTIVO' }],
      cuentas_por_cobrar: [{ id: 10, estado: 'PAGADO', pagos: [{ id: 100, monto_pagado: 150, estado_validacion: 'APROBADO' }] }],
    }),
    { estado_sistema: 'PAGADO_ACTIVO', total_inscripciones: 1, monto_pagado: 150 }
  );

  assert.deepEqual(
    clasificarEstadoAlumno({
      inscripciones: [{ id: 2, estado: 'POR_VALIDAR' }],
      cuentas_por_cobrar: [{ id: 11, estado: 'POR_VALIDAR', pagos: [{ id: 101, monto_pagado: 120, estado_validacion: 'PENDIENTE' }] }],
    }),
    { estado_sistema: 'POR_VALIDAR', total_inscripciones: 1, monto_pagado: 0 }
  );

  assert.deepEqual(
    clasificarEstadoAlumno({
      inscripciones: [{ id: 3, estado: 'PENDIENTE_PAGO' }],
      cuentas_por_cobrar: [{ id: 12, estado: 'PENDIENTE', pagos: [] }],
    }),
    { estado_sistema: 'PENDIENTE_PAGO', total_inscripciones: 1, monto_pagado: 0 }
  );

  assert.deepEqual(
    clasificarEstadoAlumno({ inscripciones: [], cuentas_por_cobrar: [] }),
    { estado_sistema: 'SIN_INSCRIPCION', total_inscripciones: 0, monto_pagado: 0 }
  );
});
