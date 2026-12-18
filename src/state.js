import fs from 'node:fs';
import path from 'node:path';

export class BotState {
  constructor(dataDir, defaults) {
    this.filePath = path.join(dataDir, 'state.json');
    fs.mkdirSync(dataDir, { recursive: true });

    this.state = {
      enabled: defaults.enabled,
      mode: defaults.mode, // 'test' | 'live'
      targetLocations: [...defaults.targetLocations],
      allowedGroups: [...defaults.allowedGroups],
      allowedBrands: [...defaults.allowedBrands],
      blockedTerms: [...defaults.blockedTerms],
      dedup: {},
      history: [],
    };

    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        ...this.state,
        ...parsed,
      };
    } catch (err) {
      console.warn('[state] No se pudo leer state.json, usando valores iniciales:', err.message);
    }
  }

  save(dedupStore) {
    try {
      if (dedupStore) {
        this.state.dedup = dedupStore.toJSON();
      }
      // Mantener solo los últimos 50 eventos en el historial local
      if (this.state.history.length > 50) {
        this.state.history = this.state.history.slice(-50);
      }
      fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch (err) {
      console.error('[state] Error guardando state.json:', err.message);
    }
  }

  addHistory(entry, dedupStore) {
    this.state.history.push({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    this.save(dedupStore);
  }
}
