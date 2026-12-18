import http from 'node:http';

/**
 * Servidor HTTP liviano requerido por Hugging Face Spaces (puerto 7860)
 * y útil para pings de keep-alive (cron-job.org / UptimeRobot).
 * No expone datos privados ni mensajes.
 */
export function startHealthServer(getStatus) {
  const port = Number(process.env.PORT || 7860);
  const host = process.env.HOST || '0.0.0.0';

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (urlPath === '/health' || urlPath === '/') {
      const status = getStatus();
      const body = JSON.stringify({
        ok: true,
        service: 'whatsapp-cupos-bot',
        connected: status.connected,
        mode: status.mode,
        enabled: status.enabled,
        monitoredGroupsCount: status.monitoredGroupsCount,
        uptimeSeconds: Math.floor(process.uptime()),
      });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  server.listen(port, host, () => {
    console.log(`🌐 Servidor de salud HTTP activo en http://${host}:${port}/health`);
  });

  return server;
}
