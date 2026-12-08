FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY bin ./bin
COPY src ./src

ENV MEROVEA_AGENT_CONFIG=/data/agent.json

ENTRYPOINT ["node", "bin/merovea-agent-mcp.mjs"]
