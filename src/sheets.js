/**
 * Envía un registro opcional a Google Sheets mediante Google Apps Script Web App (100% gratuito).
 * Si GOOGLE_SHEETS_WEBHOOK_URL está vacío, no hace nada.
 */
export async function logToGoogleSheets(webhookUrl, payload) {
  if (!webhookUrl) return;

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      console.warn(`[sheets] Google Sheets devolvió HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn('[sheets] Error enviando registro a Google Sheets:', err.message);
  }
}
