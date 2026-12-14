# Node 22 (Node 20 reached end of life in April 2026).
FROM node:22
WORKDIR /usr/src/app
COPY package*.json ./
# Exact versions from package-lock.json. Dev tools (tsx, vite) are needed to build and start.
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
EXPOSE 8080
CMD [ "npm", "start" ]
