import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');

function parseList(value, fallback = [], separator = ',') {
  if (!value || !value.trim()) return fallback;
  return value
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['true', '1', 'yes', 'si', 'sí', 'on'].includes(String(value).trim().toLowerCase());
}

function parseNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export const config = {
  // 'test' = NO le escribe a reclutadoras; te envía la simulación a tu chat personal (Dan Tú)
  // 'live' = Responde en privado a la reclutadora citando su mensaje del grupo
  mode: (process.env.BOT_MODE || 'test').trim().toLowerCase() === 'live' ? 'live' : 'test',
  enabled: parseBool(process.env.BOT_ENABLED, true),

  // Ciudades / ubicaciones objetivo (insensible a mayúsculas y tildes)
  targetLocations: parseList(process.env.TARGET_LOCATIONS, ['temuco']),

  // Grupos permitidos: puedes poner partes del nombre (ej. "CUPOS DISPONIBLES REGIONES, ZONA TEMUCO")
  // o JIDs exactos (120363...@g.us). Si queda vacío, evalúa cualquier grupo donde estés.
  allowedGroups: parseList(process.env.ALLOWED_GROUPS, [
    'cupos disponibles regiones',
    'zona temuco',
    'valdivia temu',
  ]),

  // Opcional: si lo llenas (ej. "lancome, ysl, armani"), solo responde a esas marcas.
  // Vacío = responde a cualquier marca en Temuco.
  allowedBrands: parseList(process.env.ALLOWED_BRANDS, []),

  // Opcional: palabras o días a evitar (ej. "domingo 20, lunes 21")
  blockedTerms: parseList(process.env.BLOCKED_TERMS, []),

  // Frases naturales de respuesta (separadas por "|" en .env para poder usar comas)
  firstReplies: parseList(
    process.env.FIRST_REPLIES,
    ['Hola buenas, voy', 'Hola buenas, voy!', 'Hola, buenas! Voy'],
    '|'
  ),
  followupReplies: parseList(
    process.env.FOLLOWUP_REPLIES,
    ['Voy también', 'Voy también!', 'A este también voy'],
    '|'
  ),

  // Retardo humano aleatorio (en milisegundos) antes de responder
  minDelayMs: parseNumber(process.env.MIN_DELAY_MS, 1500),
  maxDelayMs: parseNumber(process.env.MAX_DELAY_MS, 3000),

  // Ventana de deduplicación del mismo cupo repetido en varios grupos (en minutos)
  dedupWindowMinutes: parseNumber(process.env.DEDUP_WINDOW_MINUTES, 120),

  // Ventana para usar "Voy también" si ya se respondió a la misma persona por otro cupo (en minutos)
  followupWindowMinutes: parseNumber(process.env.FOLLOWUP_WINDOW_MINUTES, 30),

  // Ignorar mensajes más antiguos que X segundos (protege al reconectar/iniciar)
  maxMessageAgeSeconds: parseNumber(process.env.MAX_MESSAGE_AGE_SECONDS, 120),

  // Opcional: URL de Google Apps Script (Web App) para registrar todo gratis en Google Sheets
  googleSheetsWebhookUrl: (process.env.GOOGLE_SHEETS_WEBHOOK_URL || '').trim(),

  // Carpetas locales de sesión y estado persistente
  authDir: path.join(ROOT_DIR, 'auth_info'),
  dataDir: path.join(ROOT_DIR, 'data'),
};
