FROM node:24.14.0-bookworm-slim AS app
WORKDIR /desk
COPY package*.json ./
RUN npm ci
COPY . .
CMD ["npm","run","api"]
FROM app AS build
RUN npm run build
FROM caddy:2.10.2-alpine AS web
COPY --from=build /desk/apps/web/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
