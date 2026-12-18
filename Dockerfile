FROM node:22-slim

ENV NODE_ENV=production \
    TZ=America/Santiago \
    PORT=7860 \
    BOT_MODE=live \
    BOT_ENABLED=true \
    TARGET_LOCATIONS=temuco \
    ALLOWED_GROUPS="cupos disponibles regiones, zona temuco, valdivia temu, prueba bot"

# Hugging Face Spaces ejecuta contenedores con UID 1000
RUN useradd -m -u 1000 user || true
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src

RUN mkdir -p /app/auth_info /app/data && chown -R 1000:1000 /app

USER 1000
EXPOSE 7860

CMD ["node", "src/index.js"]
