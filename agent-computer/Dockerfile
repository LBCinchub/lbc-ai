FROM mcr.microsoft.com/playwright:v1.49.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER pwuser
CMD ["node","src/server.mjs"]
