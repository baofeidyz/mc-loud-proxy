#!/data/data/com.termux/files/usr/bin/bash
# 实时观察代理在做什么：给每行日志加上本地时间前缀，并高亮关键事件。
# 用法：bash tools/watch-live.sh [日志路径]
LOG="${1:-/storage/emulated/0/mcloud-ai-proxy/server.log}"
echo "观察 $LOG（Ctrl-C 退出）"
tail -n 0 -F "$LOG" | awk '{
  cmd = "date +%H:%M:%S"
  cmd | getline t; close(cmd)
  line = $0
  if (line ~ /\[abort\]/)      line = "!! " line
  else if (line ~ /\[fatal\]|\[error\]/) line = "** " line
  else if (line ~ /\[stream\] end/)      line = "·  " line
  else if (line ~ /\[chat\]/)            line = ">  " line
  printf "%s %s\n", t, line
  fflush()
}'
