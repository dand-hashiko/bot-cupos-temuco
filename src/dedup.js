import crypto from 'node:crypto';
import { buildCupoFingerprint } from './classifier.js';

export class DeduplicationStore {
  /**
   * @param {object} [initialData]
   * @param {number} [dedupWindowMinutes=120]
   * @param {number} [followupWindowMinutes=30]
   */
  constructor(initialData = {}, dedupWindowMinutes = 120, followupWindowMinutes = 30) {
    this.dedupWindowMs = dedupWindowMinutes * 60 * 1000;
    this.followupWindowMs = followupWindowMinutes * 60 * 1000;

    // messageId -> timestampMs (evita responder de nuevo ante mensajes editados o reintentos)
    this.seenMessageIds = new Map(Object.entries(initialData.seenMessageIds || {}));
    // `${senderKey}|${contentHash}` -> timestampMs (evita duplicar el mismo cupo publicado en 2 grupos)
    this.seenFingerprints = new Map(Object.entries(initialData.seenFingerprints || {}));
    // senderKey -> timestampMs de última respuesta (para cambiar "Hola buenas, voy" -> "Voy también")
    this.lastReplyBySender = new Map(Object.entries(initialData.lastReplyBySender || {}));
  }

  computeContentKey(senderKey, rawText) {
    const fingerprint = buildCupoFingerprint(rawText);
    const hash = crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);
    return `${senderKey}|${hash}`;
  }

  prune(now = Date.now()) {
    const maxIdAgeMs = 48 * 60 * 60 * 1000; // 48 horas
    for (const [id, ts] of this.seenMessageIds.entries()) {
      if (now - ts > maxIdAgeMs) this.seenMessageIds.delete(id);
    }

    const maxFpAgeMs = Math.max(this.dedupWindowMs * 2, 24 * 60 * 60 * 1000);
    for (const [fp, ts] of this.seenFingerprints.entries()) {
      if (now - ts > maxFpAgeMs) this.seenFingerprints.delete(fp);
    }

    const maxSenderAgeMs = Math.max(this.followupWindowMs * 4, 12 * 60 * 60 * 1000);
    for (const [sender, ts] of this.lastReplyBySender.entries()) {
      if (now - ts > maxSenderAgeMs) this.lastReplyBySender.delete(sender);
    }
  }

  /**
   * Comprueba si ya respondimos a este mensaje o a un cupo idéntico de la misma reclutadora.
   */
  checkDuplicate({ messageId, senderKey, rawText, now = Date.now() }) {
    this.prune(now);

    if (messageId && this.seenMessageIds.has(messageId)) {
      return { duplicate: true, reason: 'Mismo ID de mensaje (posible edición o reintento)' };
    }

    if (senderKey && rawText) {
      const contentKey = this.computeContentKey(senderKey, rawText);
      const prevTs = this.seenFingerprints.get(contentKey);
      if (prevTs && now - prevTs <= this.dedupWindowMs) {
        const minsAgo = Math.round((now - prevTs) / 60000);
        return {
          duplicate: true,
          reason: `Cupo ya respondido a esta misma persona hace ${minsAgo} min (publicado en otro grupo)`,
        };
      }
    }

    return { duplicate: false, reason: 'Nuevo cupo' };
  }

  /**
   * Indica si ya le respondimos a esta persona recientemente por otro cupo distinto.
   */
  isFollowupToSender(senderKey, now = Date.now()) {
    if (!senderKey) return false;
    const prevTs = this.lastReplyBySender.get(senderKey);
    return Boolean(prevTs && now - prevTs <= this.followupWindowMs);
  }

  /**
   * Registra que ya respondimos a este cupo.
   */
  markHandled({ messageId, senderKey, rawText, now = Date.now() }) {
    if (messageId) {
      this.seenMessageIds.set(messageId, now);
    }
    if (senderKey && rawText) {
      const contentKey = this.computeContentKey(senderKey, rawText);
      this.seenFingerprints.set(contentKey, now);
    }
    if (senderKey) {
      this.lastReplyBySender.set(senderKey, now);
    }
    this.prune(now);
  }

  toJSON() {
    return {
      seenMessageIds: Object.fromEntries(this.seenMessageIds),
      seenFingerprints: Object.fromEntries(this.seenFingerprints),
      lastReplyBySender: Object.fromEntries(this.lastReplyBySender),
    };
  }
}

export function pickReplyText({ isFollowup, firstReplies, followupReplies }) {
  const pool = isFollowup ? followupReplies : firstReplies;
  const fallback = isFollowup ? 'Voy también' : 'Hola buenas, voy';
  if (!Array.isArray(pool) || pool.length === 0) return fallback;
  const index = Math.floor(Math.random() * pool.length);
  return pool[index];
}
