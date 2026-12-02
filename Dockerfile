FROM node:24-alpine

# 代码播种目录（镜像内只读），运行目录 /app 是数据卷：
# entrypoint 每次启动把代码覆盖进卷，config.json / logs 等数据留在卷里持久化
COPY server.mjs app-label.mjs /seed/
COPY docker-entrypoint.sh /seed/
RUN chmod +x /seed/docker-entrypoint.sh

ENV HOST=0.0.0.0 \
    PORT=8787 \
    NODE_ENV=production

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health >/dev/null 2>&1 || exit 1

WORKDIR /app
ENTRYPOINT ["/seed/docker-entrypoint.sh"]
