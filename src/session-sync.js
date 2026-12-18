import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Serializa todos los archivos JSON de auth_info/ en un solo blob gzip+base64.
 * No requiere tar externo ni librerías adicionales.
 */
export function encodeAuthDirToBase64(authDir) {
  if (!fs.existsSync(authDir)) return '';
  const files = {};
  for (const name of fs.readdirSync(authDir)) {
    const fullPath = path.join(authDir, name);
    const stat = fs.statSync(fullPath);
    if (stat.isFile()) {
      files[name] = fs.readFileSync(fullPath, 'utf8');
    }
  }
  const json = JSON.stringify(files);
  return zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
}

/**
 * Restaura auth_info/ desde un blob gzip+base64.
 */
export function decodeBase64ToAuthDir(base64Blob, authDir) {
  if (!base64Blob || !base64Blob.trim()) return 0;
  const raw = zlib.gunzipSync(Buffer.from(base64Blob.trim(), 'base64')).toString('utf8');
  const files = JSON.parse(raw);
  fs.mkdirSync(authDir, { recursive: true });

  let count = 0;
  for (const [name, content] of Object.entries(files)) {
    // Seguridad: solo nombres simples sin rutas relativas
    const safeName = path.basename(name);
    fs.writeFileSync(path.join(authDir, safeName), String(content), 'utf8');
    count++;
  }
  return count;
}

/**
 * Al arrancar en la nube (Hugging Face Spaces):
 * 1. Si existe HF_TOKEN + HF_DATASET_REPO, intenta restaurar la sesión más reciente desde el Dataset privado.
 * 2. Si no existe creds.json todavía y está configurado AUTH_SESSION_B64, restaura desde el secreto inicial.
 */
export async function restoreSessionIfNeeded(authDir) {
  const credsPath = path.join(authDir, 'creds.json');
  if (fs.existsSync(credsPath)) {
    return { source: 'local', restoredFiles: 0 };
  }

  const hfToken = (process.env.HF_TOKEN || '').trim();
  const hfDatasetRepo = (process.env.HF_DATASET_REPO || '').trim();

  if (hfToken && hfDatasetRepo) {
    try {
      const url = `https://huggingface.co/datasets/${hfDatasetRepo}/resolve/main/auth_session.b64`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${hfToken}` },
      });
      if (res.ok) {
        const b64 = (await res.text()).trim();
        const count = decodeBase64ToAuthDir(b64, authDir);
        console.log(`☁️ Sesión restaurada desde Dataset privado de Hugging Face (${count} archivos).`);
        return { source: 'hf-dataset', restoredFiles: count };
      }
    } catch (err) {
      console.warn('[session-sync] No se pudo leer Dataset HF (se intentará AUTH_SESSION_B64):', err.message);
    }
  }

  const envBlob = (process.env.AUTH_SESSION_B64 || '').trim();
  if (envBlob) {
    try {
      const count = decodeBase64ToAuthDir(envBlob, authDir);
      console.log(`🔐 Sesión inicial restaurada desde secreto AUTH_SESSION_B64 (${count} archivos).`);
      return { source: 'env-secret', restoredFiles: count };
    } catch (err) {
      console.error('[session-sync] Error decodificando AUTH_SESSION_B64:', err.message);
    }
  }

  return { source: 'none', restoredFiles: 0 };
}

/**
 * Respalda auth_info/ en el Dataset privado de Hugging Face (si HF_TOKEN + HF_DATASET_REPO están configurados).
 * Usa el endpoint oficial NDJSON de Hugging Face Hub sin dependencias externas.
 */
export async function backupSessionToHfDataset(authDir) {
  const hfToken = (process.env.HF_TOKEN || '').trim();
  const hfDatasetRepo = (process.env.HF_DATASET_REPO || '').trim();
  if (!hfToken || !hfDatasetRepo) return false;

  try {
    const b64 = encodeAuthDirToBase64(authDir);
    if (!b64) return false;

    const ndjson = [
      JSON.stringify({ key: 'header', value: { summary: 'Auto-backup WhatsApp auth session' } }),
      JSON.stringify({
        key: 'file',
        value: {
          path: 'auth_session.b64',
          content: b64,
          encoding: 'utf-8',
        },
      }),
    ].join('\n');

    const res = await fetch(`https://huggingface.co/api/datasets/${hfDatasetRepo}/commit/main`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: ndjson,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn(`[session-sync] Error respaldando en HF Dataset (${res.status}): ${text.slice(0, 150)}`);
      return false;
    }

    console.log('☁️ Sesión de WhatsApp respaldada en Dataset privado de Hugging Face.');
    return true;
  } catch (err) {
    console.warn('[session-sync] Error en respaldo HF Dataset:', err.message);
    return false;
  }
}
