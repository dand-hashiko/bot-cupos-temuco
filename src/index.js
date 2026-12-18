import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  extractMessageContent,
  fetchLatestBaileysVersion,
  isJidGroup,
  jidNormalizedUser,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';

import { config } from './config.js';
import { classifyMessage, isAllowedGroup } from './classifier.js';
import { DeduplicationStore, pickReplyText } from './dedup.js';
import { BotState } from './state.js';
import { logToGoogleSheets } from './sheets.js';
import { startHealthServer } from './health-server.js';
import { restoreSessionIfNeeded, backupSessionToHfDataset } from './session-sync.js';

const botState = new BotState(config.dataDir, config);
const logFilePath = path.join(config.dataDir, 'bot.log');

function writeLog(level, ...args) {
  const line = `[${new Date().toLocaleString('es-CL')}] [${level}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
  try {
    fs.appendFileSync(logFilePath, line + '\n', 'utf8');
  } catch {
    // ignore log write errors
  }
}
const dedupStore = new DeduplicationStore(
  botState.state.dedup,
  config.dedupWindowMinutes,
  config.followupWindowMinutes
);

// Caché de nombres de grupos para evitar llamadas repetidas a groupMetadata
const groupNameCache = new Map();
// IDs de mensajes enviados por este bot (previene bucles en el chat "Dan (Tú)")
const sentByBotIds = new Set();
// Marca de arranque para no responder a mensajes antiguos al conectarse
const botStartedAtSec = Math.floor(Date.now() / 1000);
let sentStartupBanner = false;
let healthServerStarted = false;
let isConnected = false;
let monitoredGroupsCount = 0;
let backupTimer = null;

function scheduleSessionBackup() {
  if (backupTimer) return;
  backupTimer = setTimeout(async () => {
    backupTimer = null;
    await backupSessionToHfDataset(config.authDir);
  }, 60_000);
}

function randomDelayMs() {
  const min = Math.min(config.minDelayMs, config.maxDelayMs);
  const max = Math.max(config.minDelayMs, config.maxDelayMs);
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractIncomingText(msg) {
  if (!msg?.message) return { text: '', isQuotedReply: false, isEditOrProtocol: false };

  // Ignorar ediciones, borrados, reacciones y mensajes de protocolo
  if (
    msg.message.protocolMessage ||
    msg.message.editedMessage ||
    msg.message.reactionMessage
  ) {
    return { text: '', isQuotedReply: false, isEditOrProtocol: true };
  }

  const content = extractMessageContent(msg.message);
  if (!content) return { text: '', isQuotedReply: false, isEditOrProtocol: false };

  if (content.protocolMessage || content.editedMessage || content.reactionMessage) {
    return { text: '', isQuotedReply: false, isEditOrProtocol: true };
  }

  const text =
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    '';

  const contextInfo =
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo;

  const isQuotedReply = Boolean(contextInfo?.stanzaId);

  return { text: String(text || '').trim(), isQuotedReply, isEditOrProtocol: false };
}

function resolveSenderPrivateJid(msg) {
  const candidates = [
    msg.key?.participantPn,
    msg.key?.participantAlt,
    msg.key?.senderPn,
  ];
  for (const jid of candidates) {
    if (jid && jid.endsWith('@s.whatsapp.net')) {
      return jidNormalizedUser(jid);
    }
  }
  const participant = msg.key?.participant || msg.participant;
  if (participant) {
    return jidNormalizedUser(participant);
  }
  return null;
}

function getMyPrimaryJid(sock) {
  return sock.user?.id ? jidNormalizedUser(sock.user.id) : '';
}

function isSelfChatMessage(sock, msg) {
  const myJids = getMyJids(sock);
  const candidates = [
    msg.key?.remoteJid,
    msg.key?.remoteJidAlt,
  ]
    .filter(Boolean)
    .map((j) => jidNormalizedUser(j));

  return candidates.some((j) => myJids.has(j));
}

function normalizeSelfCommand(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  const hasBang = trimmed.startsWith('!');
  const body = hasBang ? trimmed.slice(1).trim() : trimmed;
  const lower = body.toLowerCase();

  const exactCommands = new Set([
    'ayuda',
    'help',
    'estado',
    'pausa',
    'activar',
    'modo prueba',
    'modo vivo',
    'grupos',
    'historial',
  ]);

  const prefixCommands = ['test ', 'bloquear ', 'desbloquear '];

  if (exactCommands.has(lower) || prefixCommands.some((p) => lower.startsWith(p))) {
    return { body, lower };
  }

  return null;
}

function getMyJids(sock) {
  const jids = new Set();
  if (sock.user?.id) jids.add(jidNormalizedUser(sock.user.id));
  if (sock.user?.lid) jids.add(jidNormalizedUser(sock.user.lid));
  return jids;
}

async function getGroupName(sock, groupJid) {
  if (groupNameCache.has(groupJid)) {
    return groupNameCache.get(groupJid);
  }
  try {
    const meta = await sock.groupMetadata(groupJid);
    const subject = meta?.subject || groupJid;
    groupNameCache.set(groupJid, subject);
    return subject;
  } catch {
    return groupJid;
  }
}

async function sendTracked(sock, jid, content, options = {}) {
  const sent = await sock.sendMessage(jid, content, options);
  if (sent?.key?.id) {
    sentByBotIds.add(sent.key.id);
    if (sentByBotIds.size > 500) {
      const first = sentByBotIds.values().next().value;
      sentByBotIds.delete(first);
    }
  }
  return sent;
}

async function handleSelfCommand(sock, selfJid, parsedCmd) {
  const { body, lower } = parsedCmd;
  console.log(`💬 [comando Dan (Tú)] -> "${body}" (enviando respuesta a ${selfJid})`);

  if (lower === 'ayuda' || lower === 'help') {
    await sendTracked(sock, selfJid, {
      text: [
        '🤖 *Comandos del Bot de Cupos Temuco*',
        '(Puedes escribirlos con o sin "!")',
        '',
        '• `estado` — Ver estado actual, modo y filtros',
        '• `pausa` — Pausar respuestas automáticas',
        '• `activar` — Reanudar respuestas automáticas',
        '• `modo prueba` — Solo avisa aquí (NO escribe a reclutadoras)',
        '• `modo vivo` — Responde en privado real a la reclutadora',
        '• `grupos` — Listar todos tus grupos de WhatsApp y ver cuáles se monitorean',
        '• `bloquear <texto>` — Bloquear un día o palabra (ej. `bloquear domingo 20`)',
        '• `desbloquear <texto>` — Quitar bloqueo (o `desbloquear todo`)',
        '• `test <mensaje>` — Probar el clasificador con cualquier texto de ejemplo',
        '• `historial` — Ver últimos cupos detectados',
      ].join('\n'),
    });
    return;
  }

  if (lower === 'estado') {
    const s = botState.state;
    await sendTracked(sock, selfJid, {
      text: [
        '📊 *Estado del Bot de Cupos*',
        `• Encendido: ${s.enabled ? '✅ SÍ' : '⏸️ PAUSADO'}`,
        `• Modo: ${s.mode === 'live' ? '🟢 EN VIVO (responde a reclutadoras)' : '🧪 PRUEBA (solo te avisa a ti)'}`,
        `• Ubicaciones objetivo: ${s.targetLocations.join(', ')}`,
        `• Grupos monitoreados: ${s.allowedGroups.length ? s.allowedGroups.join(' | ') : 'TODOS'}`,
        `• Filtro de marcas: ${s.allowedBrands.length ? s.allowedBrands.join(', ') : 'Todas (sin filtro)'}`,
        `• Términos/días bloqueados: ${s.blockedTerms.length ? s.blockedTerms.join(', ') : 'Ninguno'}`,
        `• Google Sheets: ${config.googleSheetsWebhookUrl ? '✅ Conectado' : '⚪ No configurado'}`,
        `• Eventos en historial: ${s.history.length}`,
      ].join('\n'),
    });
    return;
  }

  if (lower === 'pausa') {
    botState.state.enabled = false;
    botState.save(dedupStore);
    await sendTracked(sock, selfJid, { text: '⏸️ Bot *PAUSADO*. No responderá a ningún cupo hasta que envíes `activar`.' });
    return;
  }

  if (lower === 'activar') {
    botState.state.enabled = true;
    botState.save(dedupStore);
    await sendTracked(sock, selfJid, {
      text: `✅ Bot *ACTIVADO* en modo *${botState.state.mode === 'live' ? 'EN VIVO' : 'PRUEBA'}*.`,
    });
    return;
  }

  if (lower === 'modo prueba') {
    botState.state.mode = 'test';
    botState.save(dedupStore);
    await sendTracked(sock, selfJid, {
      text: '🧪 Modo cambiado a *PRUEBA*. Los cupos detectados solo llegarán a este chat como simulación.',
    });
    return;
  }

  if (lower === 'modo vivo') {
    botState.state.mode = 'live';
    botState.save(dedupStore);
    await sendTracked(sock, selfJid, {
      text: '🟢 Modo cambiado a *EN VIVO*. Cuando aparezca un cupo de Temuco en un grupo monitoreado, responderé automáticamente *en privado* a quien lo publicó citando su mensaje.',
    });
    return;
  }

  if (lower === 'grupos') {
    try {
      const groups = await sock.groupFetchAllParticipating();
      const entries = Object.values(groups);
      entries.forEach((g) => groupNameCache.set(g.id, g.subject));

      const lines = entries
        .sort((a, b) => (a.subject || '').localeCompare(b.subject || ''))
        .map((g) => {
          const monitored = isAllowedGroup(g.subject, g.id, botState.state.allowedGroups);
          return `${monitored ? '✅' : '⚪'} *${g.subject}*\n   ID: \`${g.id}\``;
        });

      await sendTracked(sock, selfJid, {
        text: [
          `📋 *Tus grupos de WhatsApp (${entries.length})*`,
          '✅ = monitoreado actualmente | ⚪ = ignorado',
          '',
          ...lines,
          '',
          'Para cambiar los grupos monitoreados, edita `ALLOWED_GROUPS` en el archivo `.env`.',
        ].join('\n'),
      });
    } catch (err) {
      await sendTracked(sock, selfJid, { text: `❌ No pude listar los grupos: ${err.message}` });
    }
    return;
  }

  if (lower.startsWith('bloquear ')) {
    const term = body.slice('bloquear '.length).trim();
    if (term) {
      if (!botState.state.blockedTerms.includes(term)) {
        botState.state.blockedTerms.push(term);
        botState.save(dedupStore);
      }
      await sendTracked(sock, selfJid, {
        text: `🚫 Bloqueado: *${term}*\nLista actual: ${botState.state.blockedTerms.join(', ')}`,
      });
    }
    return;
  }

  if (lower.startsWith('desbloquear ')) {
    const term = body.slice('desbloquear '.length).trim();
    if (term.toLowerCase() === 'todo') {
      botState.state.blockedTerms = [];
    } else {
      botState.state.blockedTerms = botState.state.blockedTerms.filter(
        (t) => t.toLowerCase() !== term.toLowerCase()
      );
    }
    botState.save(dedupStore);
    await sendTracked(sock, selfJid, {
      text: `✅ Bloqueos actualizados: ${botState.state.blockedTerms.length ? botState.state.blockedTerms.join(', ') : 'Ninguno'}`,
    });
    return;
  }

  if (lower.startsWith('test ')) {
    const sample = body.slice('test '.length).trim();
    const res = classifyMessage(sample, {
      targetLocations: botState.state.targetLocations,
      allowedBrands: botState.state.allowedBrands,
      blockedTerms: botState.state.blockedTerms,
    });

    await sendTracked(sock, selfJid, {
      text: [
        '🧪 *Resultado de prueba del clasificador*',
        `• ¿Calza?: ${res.match ? '✅ SÍ RESPONDERÍA' : '❌ NO RESPONDERÍA'}`,
        `• Motivo: ${res.reason}`,
        res.match
          ? `• Respuesta que enviaría: "${pickReplyText({
              isFollowup: false,
              firstReplies: config.firstReplies,
              followupReplies: config.followupReplies,
            })}"`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    return;
  }

  if (lower === 'historial') {
    const last = botState.state.history.slice(-8).reverse();
    if (last.length === 0) {
      await sendTracked(sock, selfJid, { text: '📭 Aún no hay cupos detectados en el historial.' });
      return;
    }
    const lines = last.map((h, i) => {
      const time = new Date(h.timestamp).toLocaleString('es-CL');
      return `${i + 1}. [${h.mode.toUpperCase()}] ${time}\n   Grupo: ${h.groupName}\n   De: ${h.senderName}\n   ${h.locationLine || '(sin detalle)'}\n   Estado: ${h.status} — "${h.replyText || '-'}"`;
    });
    await sendTracked(sock, selfJid, {
      text: ['🕘 *Últimos cupos detectados*', '', ...lines].join('\n'),
    });
  }
}

async function handleGroupMessage(sock, msg) {
  const groupJid = msg.key.remoteJid;
  if (!isJidGroup(groupJid)) return;
  if (msg.key.fromMe) return;

  // Ignorar mensajes antiguos al arrancar o reconectar
  const msgTs = Number(msg.messageTimestamp || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (msgTs > 0) {
    if (msgTs < botStartedAtSec - 10) return;
    if (nowSec - msgTs > config.maxMessageAgeSeconds) return;
  }

  const { text, isQuotedReply, isEditOrProtocol } = extractIncomingText(msg);
  if (isEditOrProtocol || !text) return;

  const groupName = await getGroupName(sock, groupJid);
  if (!isAllowedGroup(groupName, groupJid, botState.state.allowedGroups)) {
    return;
  }

  const senderPrivateJid = resolveSenderPrivateJid(msg);
  const senderName = msg.pushName || senderPrivateJid || 'Desconocido';

  const result = classifyMessage(text, {
    targetLocations: botState.state.targetLocations,
    allowedBrands: botState.state.allowedBrands,
    blockedTerms: botState.state.blockedTerms,
    isQuotedReply,
  });

  if (!result.match) {
    console.log(`[ignorado] (${groupName}) ${senderName}: ${result.reason}`);
    return;
  }

  console.log(`\n🎯 [MATCH] (${groupName}) ${senderName} -> ${result.details?.locationLine || 'Temuco'}`);

  if (!botState.state.enabled) {
    console.log('⏸️ Bot pausado (!activar para reanudar). No se envió respuesta.');
    return;
  }

  if (!senderPrivateJid) {
    console.warn('⚠️ No se pudo resolver el JID privado del remitente.');
    return;
  }

  // Verificar duplicados (mismo ID editado o mismo cupo reenviado en otro grupo por la misma persona)
  const dup = dedupStore.checkDuplicate({
    messageId: msg.key.id,
    senderKey: senderPrivateJid,
    rawText: text,
  });

  if (dup.duplicate) {
    console.log(`🔁 [duplicado evitado] ${dup.reason}`);
    return;
  }

  const isFollowup = dedupStore.isFollowupToSender(senderPrivateJid);
  const replyText = pickReplyText({
    isFollowup,
    firstReplies: config.firstReplies,
    followupReplies: config.followupReplies,
  });

  // Marcar de inmediato antes del sleep para evitar condición de carrera si entra duplicado en el otro grupo 1s después
  dedupStore.markHandled({
    messageId: msg.key.id,
    senderKey: senderPrivateJid,
    rawText: text,
  });
  botState.save(dedupStore);

  const delayMs = randomDelayMs();
  console.log(`⏱️ Esperando ${delayMs}ms antes de actuar (modo: ${botState.state.mode})...`);
  await sleep(delayMs);

  const selfJid = jidNormalizedUser(sock.user?.id || '');
  let status = 'SIMULADO_TEST';

  if (botState.state.mode === 'live') {
    try {
      // Responder EN PRIVADO a la reclutadora citando el mensaje original del grupo
      await sendTracked(sock, senderPrivateJid, { text: replyText }, { quoted: msg });
      status = 'ENVIADO_EN_VIVO';
      writeLog('INFO', `✅ [EN VIVO] Respondido en privado a ${senderName} (${senderPrivateJid}): "${replyText}"`);
    } catch (err) {
      writeLog('WARN', `⚠️ Falló respuesta con cita a ${senderPrivateJid} (${err.message}), reintentando sin cita...`);
      try {
        const fallbackText = `${replyText}${result.details?.locationLine ? ` (${result.details.locationLine})` : ''}`;
        await sendTracked(sock, senderPrivateJid, { text: fallbackText });
        status = 'ENVIADO_EN_VIVO_SIN_CITA';
        writeLog('INFO', `✅ [EN VIVO fallback] Respondido a ${senderName}: "${fallbackText}"`);
      } catch (err2) {
        status = `ERROR: ${err2.message}`;
        writeLog('ERROR', `❌ Error enviando respuesta privada a ${senderPrivateJid}: ${err2.message}`);
      }
    }

    // Aviso en tu propio chat "Dan (Tú)" para que sepas de inmediato qué pasó
    if (selfJid) {
      await sendTracked(sock, selfJid, {
        text: [
          status.startsWith('ENVIADO') ? '✅ *Cupo respondido automáticamente*' : '❌ *Error al responder cupo*',
          `• Estado: ${status}`,
          `• Grupo: ${groupName}`,
          `• Reclutadora: ${senderName}`,
          `• Respuesta privada: "${replyText}"`,
          result.details?.locationLine ? `• Lugar: ${result.details.locationLine}` : '',
          result.details?.dateLine ? `• Fecha: ${result.details.dateLine}` : '',
          result.details?.payLine ? `• Pago: ${result.details.payLine}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    }
  } else {
    // MODO PRUEBA: NO escribe a la reclutadora; te muestra todo en tu chat personal "Dan (Tú)"
    console.log(`🧪 [MODO PRUEBA] Habría respondido a ${senderName}: "${replyText}"`);
    if (selfJid) {
      await sendTracked(
        sock,
        selfJid,
        {
          text: [
            '🧪 *SIMULACIÓN (MODO PRUEBA)* — No se envió a la reclutadora',
            `• Grupo: ${groupName}`,
            `• Remitente: ${senderName} (${senderPrivateJid})`,
            `• Habría respondido en privado: *"${replyText}"*`,
            `• Tipo: ${isFollowup ? 'Seguimiento ("voy también")' : 'Primera respuesta'}`,
            '',
            'Si todo se ve bien, envía `!modo vivo` para activar respuestas reales.',
          ].join('\n'),
        },
        { quoted: msg }
      );
    }
  }

  const record = {
    mode: botState.state.mode,
    groupName,
    senderName,
    senderJid: senderPrivateJid,
    locationLine: result.details?.locationLine || '',
    brandLine: result.details?.brandLine || '',
    dateLine: result.details?.dateLine || '',
    payLine: result.details?.payLine || '',
    replyText,
    status,
    rawText: text,
  };

  botState.addHistory(record, dedupStore);
  await logToGoogleSheets(config.googleSheetsWebhookUrl, record);
}

async function startBot() {
  if (!healthServerStarted) {
    healthServerStarted = true;
    startHealthServer(() => ({
      connected: isConnected,
      mode: botState.state.mode,
      enabled: botState.state.enabled,
      monitoredGroupsCount,
    }));
  }

  fs.mkdirSync(config.authDir, { recursive: true });
  await restoreSessionIfNeeded(config.authDir);
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const { version } = await fetchLatestBaileysVersion();

  console.log('==================================================');
  console.log('🤖 Bot Automático de Cupos WhatsApp (Temuco)');
  console.log(`   Modo actual : ${botState.state.mode.toUpperCase()} (${botState.state.mode === 'test' ? 'SEGURO - solo avisa a Dan Tú' : 'RESPONDE EN VIVO'})`);
  console.log(`   Estado      : ${botState.state.enabled ? 'ACTIVO' : 'PAUSADO'}`);
  console.log(`   Ubicaciones : ${botState.state.targetLocations.join(', ')}`);
  console.log(`   Grupos      : ${botState.state.allowedGroups.join(' | ') || 'TODOS'}`);
  console.log('==================================================');

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.windows('Desktop'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', async () => {
    await saveCreds();
    scheduleSessionBackup();
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 Escanea este código QR desde tu celular:');
      console.log('   WhatsApp -> Menú (⋮) -> Dispositivos vinculados -> Vincular un dispositivo\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isConnected = true;
      console.log('\n✅ ¡WhatsApp conectado correctamente!');
      console.log('💡 Escribe "!ayuda" o "!grupos" en tu propio chat "Dan (Tú)" para controlar el bot desde el celular.\n');

      // Precargar nombres de grupos para que el primer cupo responda en milisegundos
      const monitoredNames = [];
      try {
        const groups = await sock.groupFetchAllParticipating();
        const entries = Object.values(groups);
        for (const g of entries) {
          groupNameCache.set(g.id, g.subject);
          if (isAllowedGroup(g.subject, g.id, botState.state.allowedGroups)) {
            monitoredNames.push(g.subject);
            console.log(`   👀 Monitoreando grupo: ${g.subject} (${g.id})`);
          }
        }
        monitoredGroupsCount = monitoredNames.length;
        console.log(`   Total grupos encontrados: ${entries.length} | Monitoreados: ${monitoredNames.length}\n`);
      } catch (err) {
        console.warn('[init] No se pudieron precargar los grupos:', err.message);
      }

      // Enviar mensaje de confirmación a "Dan (Tú)" al iniciar para comprobar entrega inmediata
      if (!sentStartupBanner) {
        sentStartupBanner = true;
        const selfJid = getMyPrimaryJid(sock);
        writeLog('INFO', `Conectado en modo ${botState.state.mode.toUpperCase()} | Grupos monitoreados: ${monitoredNames.join(', ')}`);
        if (selfJid) {
          try {
            await sendTracked(sock, selfJid, {
              text: [
                '🤖 *Bot de Cupos Temuco OPERATIVO*',
                `• Modo actual: *${botState.state.mode === 'live' ? '🟢 EN VIVO (responde automático en privado)' : '🧪 PRUEBA'}*`,
                `• Grupos monitoreados (${monitoredNames.length}): ${monitoredNames.length ? monitoredNames.join(', ') : 'Ninguno coincide con ALLOWED_GROUPS'}`,
                '',
                'Comandos aquí: `estado`, `pausa`, `activar`, `bloquear <día>`, `historial`, `ayuda`.',
              ].join('\n'),
            });
            writeLog('INFO', `📨 Mensaje de bienvenida enviado a Dan (Tú) (${selfJid})`);
          } catch (err) {
            writeLog('ERROR', `❌ Error enviando mensaje de bienvenida a Dan (Tú): ${err.message}`);
          }
        }
      }
    }

    if (connection === 'close') {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`🔌 Conexión cerrada (código: ${statusCode}). ¿Reconectar?: ${shouldReconnect}`);

      if (shouldReconnect) {
        setTimeout(() => startBot(), 4000);
      } else {
        console.log('❌ Sesión cerrada desde el celular. Borra la carpeta "auth_info" y vuelve a iniciar para escanear QR.');
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const selfPrimaryJid = getMyPrimaryJid(sock);

    for (const msg of messages) {
      try {
        if (!msg?.message || !msg?.key?.remoteJid) continue;
        if (msg.key.id && sentByBotIds.has(msg.key.id)) continue;

        // 1) Comandos enviados por ti mismo en tu chat personal "Dan (Tú)"
        if (msg.key.fromMe && isSelfChatMessage(sock, msg)) {
          const msgTs = Number(msg.messageTimestamp || 0);
          if (msgTs > 0 && msgTs < botStartedAtSec - 5) continue;

          const { text, isEditOrProtocol } = extractIncomingText(msg);
          if (isEditOrProtocol || !text) continue;

          console.log(`📩 [Dan (Tú)] (${type}) remoteJid=${msg.key.remoteJid} texto="${text.slice(0, 80)}"`);
          const parsedCmd = normalizeSelfCommand(text);
          if (parsedCmd && selfPrimaryJid) {
            await handleSelfCommand(sock, selfPrimaryJid, parsedCmd);
          }
          continue;
        }

        // 2) Mensajes entrantes en grupos (solo tiempo real 'notify')
        if (type !== 'notify') continue;
        if (isJidGroup(msg.key.remoteJid)) {
          await handleGroupMessage(sock, msg);
        }
      } catch (err) {
        console.error('[upsert] Error procesando mensaje:', err);
      }
    }
  });
}

process.on('SIGTERM', async () => {
  console.log('🛑 SIGTERM recibido, respaldando sesión antes de salir...');
  await backupSessionToHfDataset(config.authDir);
  process.exit(0);
});

startBot().catch((err) => {
  console.error('Error fatal iniciando el bot:', err);
  process.exit(1);
});
