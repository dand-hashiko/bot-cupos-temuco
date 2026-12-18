/**
 * Normaliza texto para comparaciones robustas:
 * - minúsculas
 * - sin tildes/diacríticos
 * - espacios colapsados
 */
export function normalizeText(text = '') {
  return String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extrae una huella normalizada del contenido del cupo para detectar
 * si el mismo aviso fue reenviado en 2 grupos distintos por la misma persona.
 */
export function buildCupoFingerprint(text = '') {
  return normalizeText(text)
    // Quita emojis y símbolos decorativos pero conserva letras, números y $
    .replace(/[^a-z0-9$\s]/g, ' ')
    // Quita encabezados variables
    .replace(/\bcupos?\s+disponibles?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CLOSED_PATTERNS = [
  /\bcubiert[oa]s?\b/,
  /\bya\s+(fue\s+)?tomad[oa]\b/,
  /\bcupo\s+cerrad[oa]\b/,
  /\bcerrad[oa]\b/,
  /\bno\s+disponible\b/,
  /\bagotad[oa]\b/,
  /\bcancelad[oa]\b/,
];

const NON_OFFER_PATTERNS = [
  /\bse\s+realizara\s+formacion\b/,
  /\bformaciones\s+de\s+marca\b/,
  /\bno\s+se\s+pueden\s+compartir\b/,
  /\bles\s+(mando|envio|puedo\s+enviar)\s+(el\s+)?link\b/,
  /\bde\s+manera\s+online\b/,
  /\bconstante(mente)?\s+activos\b/,
  /\bpasara\s+por\s+entrevista\b/,
];

const OFFER_SIGNALS = [
  /\bcupo\s+disponible\b/,
  /\bpart\s*-?\s*time\b/,
  /\bapoyo\b/,
  /\bliquidos?\b/,
  /\bpor\s+dia\b/,
  /\$\s*\d{2,3}[.,]\d{3}/,
  /\b\d{2,3}[.,]\d{3}\s+liquidos?\b/,
  /\bfull\s*-?\s*time\b/,
  /\breemplazo\b/,
  /\bturno\b/,
];

/**
 * Extrae metadatos útiles del mensaje (tienda, marcas, pago, fechas) para logs y notificaciones.
 */
export function extractCupoDetails(rawText = '') {
  const lines = String(rawText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const locationLine =
    lines.find((l) => /part\s*-?\s*time|apoyo|full\s*-?\s*time|reemplazo|ripley|paris|falabella|temuco/i.test(l)) || '';
  const brandLine = lines.find((l) => /^[^\w]*por\s+/i.test(l) || /💄/.test(l)) || '';
  const dateLine = lines.find((l) => /📆|para\s+(este|el|los)|desde\s+este|los\s+dias/i.test(l)) || '';
  const payLine = lines.find((l) => /\$|💲|liquidos?/i.test(l)) || '';

  return {
    locationLine,
    brandLine,
    dateLine,
    payLine,
  };
}

/**
 * Evalúa si un mensaje de grupo corresponde a un cupo disponible que calza con las reglas.
 *
 * @param {string} rawText - Texto propio del mensaje (NO incluir texto citado de replies).
 * @param {object} options
 * @param {string[]} options.targetLocations - Ej. ['temuco']
 * @param {string[]} [options.allowedBrands] - Ej. [] (vacío = todas)
 * @param {string[]} [options.blockedTerms] - Ej. ['domingo 20']
 * @param {boolean} [options.isQuotedReply] - Si el mensaje es una respuesta citando otro mensaje
 * @returns {{ match: boolean, reason: string, matchedLocation?: string, details?: object }}
 */
export function classifyMessage(
  rawText,
  {
    targetLocations = ['temuco'],
    allowedBrands = [],
    blockedTerms = [],
    isQuotedReply = false,
  } = {}
) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { match: false, reason: 'Mensaje vacío' };
  }

  const normalized = normalizeText(text);

  // 1. Si es una respuesta corta (ej. "Cubierto", "Listo", "Gracias", "Tomado")
  if (isQuotedReply && normalized.length < 30 && !/\bcupo\s+disponible\b/.test(normalized)) {
    return { match: false, reason: 'Respuesta corta citando otro mensaje' };
  }

  // 2. Descartar avisos cerrados / cubiertos
  for (const pattern of CLOSED_PATTERNS) {
    if (pattern.test(normalized)) {
      return { match: false, reason: `Mensaje indica cupo cubierto/cerrado (${pattern})` };
    }
  }

  // 3. Descartar avisos de formación / recordatorios de links
  // Nota: NO descartamos "Puede ser formación biotherm o lancome" dentro de un cupo real.
  for (const pattern of NON_OFFER_PATTERNS) {
    if (pattern.test(normalized)) {
      return { match: false, reason: `Aviso de formación o recordatorio (${pattern})` };
    }
  }

  // 4. Verificar que coincida con alguna ubicación objetivo (ej. Temuco)
  const normalizedTargets = targetLocations.map(normalizeText).filter(Boolean);
  const matchedLocation = normalizedTargets.find((loc) => normalized.includes(loc));
  if (!matchedLocation) {
    return { match: false, reason: `No menciona ubicación objetivo (${normalizedTargets.join(', ')})` };
  }

  // 5. Verificar que realmente sea una oferta de cupo/turno y no conversación suelta sobre Temuco
  const offerSignalCount = OFFER_SIGNALS.reduce(
    (count, pattern) => (pattern.test(normalized) ? count + 1 : count),
    0
  );
  const hasExplicitHeader = /\bcupo\s+disponible\b/.test(normalized);

  if (!hasExplicitHeader && offerSignalCount < 2) {
    return {
      match: false,
      reason: 'Menciona la ubicación pero no tiene suficientes señales de oferta laboral/cupo',
    };
  }

  // 6. Verificar términos bloqueados (ej. días en los que el usuario no puede)
  const normalizedBlocked = blockedTerms.map(normalizeText).filter(Boolean);
  const hitBlocked = normalizedBlocked.find((term) => normalized.includes(term));
  if (hitBlocked) {
    return { match: false, reason: `Contiene término bloqueado: "${hitBlocked}"` };
  }

  // 7. Filtro opcional de marcas
  const normalizedBrands = allowedBrands.map(normalizeText).filter(Boolean);
  if (normalizedBrands.length > 0) {
    const matchedBrand = normalizedBrands.find((brand) => normalized.includes(brand));
    if (!matchedBrand) {
      return {
        match: false,
        reason: `No coincide con marcas permitidas (${normalizedBrands.join(', ')})`,
      };
    }
  }

  return {
    match: true,
    reason: 'Cupo disponible válido en ubicación objetivo',
    matchedLocation,
    details: extractCupoDetails(text),
  };
}

/**
 * Verifica si un grupo (por nombre o JID) está dentro de la lista permitida.
 */
export function isAllowedGroup(groupName = '', groupJid = '', allowedGroups = []) {
  if (!allowedGroups || allowedGroups.length === 0) return true;

  const normName = normalizeText(groupName);
  const normJid = normalizeText(groupJid);

  return allowedGroups.some((rule) => {
    const normRule = normalizeText(rule);
    if (!normRule) return false;
    return normJid === normRule || normName.includes(normRule);
  });
}
