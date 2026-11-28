FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
RUN groupadd -g 10001 babyphone && useradd -u 10001 -g babyphone -m -s /usr/sbin/nologin babyphone
USER 10001:10001
EXPOSE 3000
CMD ["node", "server.js"]
