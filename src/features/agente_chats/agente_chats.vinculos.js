import { prisma } from '../../config/database.config.js';
import { normalizePhoneKey, normalizeText } from '../../shared/utils/phone.util.js';

/**
 * Índice en memoria: clave de teléfono normalizada -> alumnos / apoderados que la usan.
 * Las dos bases son distintas, así que el cruce se hace aquí y no con un JOIN.
 * Se cachea 60 s: son unos pocos miles de filas y evita ir a Prisma en cada tecleo del buscador.
 */
const TTL_MS = 60_000;
let cache = { expira: 0, indice: null };
let pendiente = null;

const construirIndice = async () => {
  const [alumnos, contactos] = await Promise.all([
    prisma.usuarios.findMany({
      where: { alumnos: { isNot: null }, telefono_personal: { not: null } },
      select: { id: true, nombres: true, apellidos: true, telefono_personal: true, activo: true },
    }),
    prisma.alumnos_contactos.findMany({
      select: {
        alumno_id: true,
        nombre_completo: true,
        relacion: true,
        telefono: true,
        alumnos: { select: { usuarios: { select: { nombres: true, apellidos: true, activo: true } } } },
      },
    }),
  ]);

  const porClave = new Map();
  const alumnosPorNombre = [];
  const agregar = (clave, vinculo) => {
    if (!clave) return;
    const lista = porClave.get(clave) ?? [];
    if (!lista.some((v) => v.alumno_id === vinculo.alumno_id && v.tipo === vinculo.tipo)) {
      lista.push(vinculo);
      porClave.set(clave, lista);
    }
  };

  for (const u of alumnos) {
    const nombre = `${u.nombres} ${u.apellidos}`.trim();
    const clave = normalizePhoneKey(u.telefono_personal);
    agregar(clave, { tipo: 'alumno', alumno_id: u.id, nombre, activo: u.activo !== false });
    if (clave) alumnosPorNombre.push({ clave, nombreNorm: normalizeText(nombre) });
  }

  for (const c of contactos) {
    const u = c.alumnos?.usuarios;
    const nombreAlumno = u ? `${u.nombres} ${u.apellidos}`.trim() : `Alumno #${c.alumno_id}`;
    const clave = normalizePhoneKey(c.telefono);
    agregar(clave, {
      tipo: 'contacto',
      alumno_id: c.alumno_id,
      nombre: nombreAlumno,
      contacto: c.nombre_completo,
      relacion: c.relacion,
      activo: u ? u.activo !== false : true,
    });
    if (clave) alumnosPorNombre.push({ clave, nombreNorm: normalizeText(`${nombreAlumno} ${c.nombre_completo}`) });
  }

  return { porClave, alumnosPorNombre, claves: [...porClave.keys()] };
};

export const obtenerIndiceVinculos = async () => {
  if (cache.indice && cache.expira > Date.now()) return cache.indice;
  if (!pendiente) {
    pendiente = construirIndice()
      .then((indice) => {
        cache = { indice, expira: Date.now() + TTL_MS };
        return indice;
      })
      .finally(() => {
        pendiente = null;
      });
  }
  return pendiente;
};

export const invalidarIndiceVinculos = () => {
  cache = { expira: 0, indice: null };
};

/** Solo para pruebas: fija un índice artificial (misma forma que construirIndice). */
export const __fijarIndiceParaPruebas = (indice) => {
  cache = { indice, expira: Date.now() + 10 * 60_000 };
};

/** Arma un índice a partir de una lista simple; útil para pruebas sin tocar la BD principal. */
export const __armarIndice = (entradas) => {
  const porClave = new Map();
  const alumnosPorNombre = [];
  for (const { telefono, ...vinculo } of entradas) {
    const clave = normalizePhoneKey(telefono);
    if (!clave) continue;
    porClave.set(clave, [...(porClave.get(clave) ?? []), vinculo]);
    alumnosPorNombre.push({ clave, nombreNorm: normalizeText(`${vinculo.nombre} ${vinculo.contacto ?? ''}`) });
  }
  return { porClave, alumnosPorNombre, claves: [...porClave.keys()] };
};

/** Claves de teléfono de alumnos/apoderados cuyo nombre contiene el texto buscado. */
export const clavesPorNombre = (indice, texto) => {
  const needle = normalizeText(texto);
  if (needle.length < 3) return [];
  const claves = new Set();
  for (const item of indice.alumnosPorNombre) {
    if (item.nombreNorm.includes(needle)) claves.add(item.clave);
  }
  return [...claves];
};

/**
 * Resuelve el vínculo de una conversación.
 * 1) por wa_id (teléfono real de WhatsApp)  2) por un teléfono que el cliente escribió en el chat.
 */
export const resolverVinculo = (indice, { claveWaId, telefonosEnTexto = [] }) => {
  if (claveWaId && indice.porClave.has(claveWaId)) {
    return { origen: 'wa_id', clave: claveWaId, coincidencias: indice.porClave.get(claveWaId) };
  }
  for (const tel of telefonosEnTexto) {
    const clave = normalizePhoneKey(tel);
    if (clave && indice.porClave.has(clave)) {
      return { origen: 'texto', clave, coincidencias: indice.porClave.get(clave) };
    }
  }
  return null;
};
