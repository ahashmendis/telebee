FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js call.js session.js sync.js stage.js ./
COPY manifest.json background.js content.js overlay.js bridge.js sidepanel.html sidepanel.css sidepanel.js popout.html popout.css popout.js popup.html popup.css popup.js ./
COPY web ./web
COPY scripts ./scripts
# Set TELEBEE_SERVER_URL at build time only if the site is hosted somewhere else.
ARG TELEBEE_SERVER_URL=""
RUN TELEBEE_SERVER_URL="$TELEBEE_SERVER_URL" node scripts/build-web.mjs
ENV PORT=3001
EXPOSE 3001
CMD ["node", "server.js"]
