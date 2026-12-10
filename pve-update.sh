#!/usr/bin/env bash
#
# 更新 Proxmox VE 容器裡的簽章工具。在「PVE 節點的 shell」執行，不是在容器裡。
#
#   CTID=201 bash -c "$(curl -fsSL https://raw.githubusercontent.com/lchanc3/pdfsign/main/pve-update.sh)"
#
# 可用環境變數：
#   CTID=201                       # 容器編號（必填）
#   PDFSIGN_PLUGINS=all            # all（預設）、none，或逗號分隔的外掛名稱
#   REPO=lchanc3/pdfsign REF=main  # 從哪個 GitHub repo、分支或 tag 抓程式
#   VERBOSE=1
#
# port 沿用容器裡原本的設定；已經改過的規則檔不會被覆蓋。
#
set -euo pipefail

REPO=${REPO:-lchanc3/pdfsign}
REF=${REF:-main}
PLUGINS=${PDFSIGN_PLUGINS:-all}
VERBOSE=${VERBOSE:-0}

say() { printf '  \033[36m→\033[0m %s\n' "$*"; }
ok()  { printf '  \033[32m✓\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

command -v pct >/dev/null || die "找不到 pct，這個腳本要在 Proxmox VE 節點上執行"
[[ $EUID -eq 0 ]] || die "請用 root 執行"
[[ -n ${CTID:-} ]] || die "請指定容器編號：CTID=201 bash -c \"\$(curl -fsSL ...)\""
pct status "$CTID" 2>/dev/null | grep -q running || die "容器 $CTID 不存在或沒有在執行"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

say "下載 $REPO@$REF"
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$TMP/src.tar.gz" \
  || die "下載程式失敗（REPO=$REPO REF=$REF）"

say "傳入容器 $CTID"
pct push "$CTID" "$TMP/src.tar.gz" /opt/pdfsign-src.tar.gz
pct exec "$CTID" -- bash -c "rm -rf /opt/pdfsign-src && mkdir -p /opt/pdfsign-src \
  && tar -xzf /opt/pdfsign-src.tar.gz -C /opt/pdfsign-src --strip-components=1 \
  && rm /opt/pdfsign-src.tar.gz"
ok "程式檔已傳入"

pct exec "$CTID" -- env PDFSIGN_PLUGINS="$PLUGINS" VERBOSE="$VERBOSE" \
  bash /opt/pdfsign-src/install.sh
