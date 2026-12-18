#!/usr/bin/env bash
# 上传公司插件目录到服务器
#
# 默认拒绝「本地目录比线上少插件」的上传，避免 rsync --delete 把已上架包删掉。
# 确认要收缩目录时：FORCE=1 ./scripts/internal-market/upload.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# 允许 REG_DIR / REMOTE_ROOT / DSHM_REGISTRY_URL 覆盖：
#   中软默认 company-registry → /www/wwwroot/dsh-plugins
#   鼎泰：REG_DIR=…/company-registry-jxdt REMOTE_ROOT=…/dsh-plugins-jxdt
REG_DIR="${REG_DIR:-$ROOT/company-registry}"
KEY="${SSH_KEY:-$HOME/.ssh/tc_staging_deploy}"
HOST="${SSH_HOST:-root@175.178.238.31}"
REMOTE_ROOT="${REMOTE_ROOT:-/www/wwwroot/dsh-plugins}"
MARKET_URL="${DSHM_REGISTRY_URL:-http://175.178.238.31/dsh-plugins/plugins.json}"
FORCE="${FORCE:-0}"

echo "==> 上传目标 REG_DIR=$REG_DIR"
echo "==> 上传目标 REMOTE_ROOT=$REMOTE_ROOT"
echo "==> 上传目标 MARKET_URL=$MARKET_URL"

[[ -f "$REG_DIR/plugins.json" ]] || { echo "请先运行 pack.sh" >&2; exit 1; }
[[ -d "$REG_DIR/npm" ]] || { echo "请先运行 pack.sh（需生成 npm/）" >&2; exit 1; }

export REG_DIR MARKET_URL FORCE
python3 <<'PY'
import json, os, sys, urllib.request
from pathlib import Path
from urllib.parse import urlparse

reg = Path(os.environ["REG_DIR"])
market_url = os.environ["MARKET_URL"]
force = os.environ.get("FORCE", "0") == "1"
u = urlparse(market_url)
if u.scheme not in ("http", "https") or not u.netloc:
    print("错误: MARKET_URL 只允许 http/https", file=sys.stderr)
    sys.exit(2)
local = json.loads((reg / "plugins.json").read_text(encoding="utf-8"))
local_names = {p.get("name") for p in (local.get("plugins") or []) if p.get("name")}
print(f"本地目录 {len(local_names)} 个: " + ", ".join(sorted(local_names)), flush=True)

try:
    with urllib.request.urlopen(market_url, timeout=15) as r:
        remote = json.loads(r.read().decode())
    remote_names = {p.get("name") for p in (remote.get("plugins") or []) if p.get("name")}
    print(f"线上目录 {len(remote_names)} 个: " + ", ".join(sorted(remote_names)), flush=True)
    dropped = sorted(remote_names - local_names)
    if dropped and not force:
        print("错误: 本地 plugins.json 缺少线上已有插件，上传会把它们从「发现」删掉:", file=sys.stderr)
        for n in dropped:
            print(f"  - {n}", file=sys.stderr)
        print("先 pack 齐，或确认要下架时 FORCE=1 再上传。", file=sys.stderr)
        sys.exit(2)
    if dropped and force:
        print("FORCE=1：将从线上移除: " + ", ".join(dropped), flush=True)
except Exception as e:
    if not force:
        print(f"错误: 无法读取线上目录以做安全核对: {e}", file=sys.stderr)
        print("网络可用后再传，或 FORCE=1 跳过核对。", file=sys.stderr)
        sys.exit(2)
    print(f"FORCE=1：跳过线上核对（{e}）", flush=True)
PY

ssh -i "$KEY" "$HOST" "mkdir -p '$REMOTE_ROOT/artifacts' '$REMOTE_ROOT/npm'"

# 先把线上多出来的历史 tgz 拉回本地，再 --delete 推上去。
# 否则本机 artifacts 缺旧版时会把同事 Profile 钉死的版本从私服抹掉 →
# ERR_PNPM_NO_MATCHING_VERSION（例如曾钉 @zhongruan/dsh-cursor-chat@0.2.4）。
echo "==> 合并线上历史制品（防删旧版本）…"
mkdir -p "$REG_DIR/artifacts" "$REG_DIR/npm"
rsync -az -e "ssh -i $KEY" "$HOST:$REMOTE_ROOT/artifacts/" "$REG_DIR/artifacts/"
rsync -az -e "ssh -i $KEY" "$HOST:$REMOTE_ROOT/npm/" "$REG_DIR/npm/"
# 拉回后重编 packument，把远程独有版本写进 index.json /latest
"$ROOT/scripts/internal-market/generate-registry.sh"

# 本机 Profile 钉了私服上没有的版本时拒绝上传。
# 源码版本还没 pack 只提示，市场继续用已有制品。
# 鼎泰独立市场（仅 2 包）可 SKIP_PIN_CHECK=1，避免被中软 Profile 钉死版本拦住。
if [[ "${SKIP_PIN_CHECK:-0}" == "1" ]]; then
  echo "==> SKIP_PIN_CHECK=1，跳过 Profile 钉死核对"
else
  echo "==> 核对源码版本与本机 Profile 钉死版本…"
  ROOT="$ROOT" REG_DIR="$REG_DIR" python3 "$ROOT/scripts/internal-market/check-pins.py"
fi

# dsh-tools 的 scp 是 Cygwin，不认 Git Bash 的 /d/ 路径。目录清单与制品一样走 rsync。
rsync -az -e "ssh -i $KEY" "$REG_DIR/plugins.json" "$HOST:$REMOTE_ROOT/plugins.json"
rsync -az -e "ssh -i $KEY" --delete "$REG_DIR/artifacts/" "$HOST:$REMOTE_ROOT/artifacts/"
rsync -az -e "ssh -i $KEY" --delete "$REG_DIR/npm/" "$HOST:$REMOTE_ROOT/npm/"

echo "上传完成。验证 npm /latest（市场「更新」按钮依赖）…"
export REG_DIR MARKET_URL
python3 <<'PY'
import json, os, sys, urllib.request
from pathlib import Path
from urllib.parse import urlparse

reg = Path(os.environ["REG_DIR"])
base = os.environ["MARKET_URL"].rsplit("/", 1)[0]  # …/dsh-plugins
doc = json.loads((reg / "plugins.json").read_text(encoding="utf-8"))
failed = []
for p in doc.get("plugins") or []:
    name = str(p.get("npm") or p.get("name") or "")
    want = str(p.get("version") or "")
    if not name.startswith("@") or "/" not in name or not want:
        continue
    url = f"{base}/npm/{name}/latest"
    try:
        with urllib.request.urlopen(url, timeout=15) as r:
            body = json.loads(r.read().decode())
        got = str(body.get("version") or "")
        if got != want:
            failed.append(f"{name}: latest={got or '?'} want={want} ({url})")
        else:
            print(f"  OK {name}@latest → {got}", flush=True)
    except Exception as e:
        failed.append(f"{name}: {e} ({url})")
if failed:
    print("错误: 私服未提供可用的 /latest，用户市场无法点「更新」:", file=sys.stderr)
    for line in failed:
        print(f"  - {line}", file=sys.stderr)
    sys.exit(2)
print("npm /latest 全部通过", flush=True)
PY

echo ""
echo "其它核对:"
echo "  curl -sS http://175.178.238.31/dsh-plugins/plugins.json"
echo "  # 若 npm 目录 URL 仍 500：检查服务器 extension 里 dsh-plugins.conf 是否用 rewrite→index.json"
echo ""
echo "终端用户：设置 → 插件市场 → 对该插件点「更新」（不必跑 install-latest）。"
echo "开发机绕过市场强制覆盖（可选）: ./scripts/internal-market/install-latest.sh"
