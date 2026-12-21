# Build from this directory: docker build -t quanta-signal signal
FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
WORKDIR /app
# The relay's only dependency. Keep the version in step with package-lock.json.
RUN npm install --no-save --no-package-lock --ignore-scripts ws@8.23.4 && npm cache clean --force
COPY server.mjs ./
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
