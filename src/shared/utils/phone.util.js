/**
 * Normalización de teléfonos para cruzar WhatsApp (wa_id) con la base de alumnos.
 *
 * Regla: se ignoran espacios, guiones, paréntesis, "+" y el prefijo "00".
 * - Móvil peruano (51 + 9 dígitos, o 9 dígitos que empiezan en 9) => clave de 9 dígitos.
 * - Cualquier otro número => los dígitos completos (con código de país).
 *
 * Así "+51 907 249 324", "51907249324", "907-249-324" y "907249324" producen la misma clave.
 * El SQL del agente (agente_chats.service.js) aplica exactamente la misma regla sobre el wa_id.
 */
export const normalizePhoneKey = (raw) => {
  if (raw === null || raw === undefined) return null;
  let digits = String(raw).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  if (digits.length === 11 && digits.startsWith('51')) return digits.slice(2);
  if (digits.length === 9 && digits.startsWith('9')) return digits;
  if (digits.length < 7) return null; // demasiado corto para ser un teléfono
  return digits;
};

/** Formato legible: +51 907 249 324 (Perú) o +<dígitos> para el resto. */
export const formatPhonePretty = (key) => {
  if (!key) return null;
  if (/^9\d{8}$/.test(key)) return `+51 ${key.slice(0, 3)} ${key.slice(3, 6)} ${key.slice(6)}`;
  return `+${key}`;
};

/** Quita tildes y pasa a minúsculas para comparar nombres. */
export const normalizeText = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
