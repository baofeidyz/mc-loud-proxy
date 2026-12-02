#!/bin/sh
# 代码属于镜像：每次启动从 /seed 覆盖到数据卷 /app，镜像升级即代码升级
# 数据（config.json / identity.txt / app-labels.json / logs）留在卷里不动
set -e
cp /seed/server.mjs /seed/app-label.mjs /app/
exec node /app/server.mjs
