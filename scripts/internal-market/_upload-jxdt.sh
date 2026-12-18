#!/usr/bin/env bash
# 仅上传江西鼎泰市场（dsh-plugins-jxdt）：专家技能连接器 + 设备分析
# 与中软 company-registry / dsh-plugins 完全隔离；发现页必须始终只有这 2 个。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC1091
source "$ROOT/scripts/internal-market/windows-env.sh"

JXDT_REG="$ROOT/company-registry-jxdt"
ALLOW="@zhongruan/dsh-esc,@zhongruan/dsh-device-assist"
ESC_TGZ="zhongruan-dsh-esc-0.1.93.tgz"
ASSIST_TGZ="zhongruan-dsh-device-assist-0.4.16.tgz"

mkdir -p "$JXDT_REG/artifacts" "$JXDT_REG/npm"

echo "==> 准备鼎泰制品（仅两包）…"
rm -rf "$JXDT_REG/artifacts" "$JXDT_REG/npm"
mkdir -p "$JXDT_REG/artifacts" "$JXDT_REG/npm"
cp -f "$ROOT/company-registry/artifacts/$ESC_TGZ" "$JXDT_REG/artifacts/"
cp -f "$ROOT/company-registry/artifacts/$ASSIST_TGZ" "$JXDT_REG/artifacts/"
curl -sS "http://175.178.238.31/dsh-plugins-jxdt/plugins.json" > "$JXDT_REG/plugins.json"

export REG_DIR="$JXDT_REG"
export REMOTE_ROOT="/www/wwwroot/dsh-plugins-jxdt"
export DSHM_REGISTRY_URL="http://175.178.238.31/dsh-plugins-jxdt/plugins.json"
export REGISTRY_TITLE_ZH="江西鼎泰插件市场"
export REGISTRY_TITLE_EN="jxdt DSH plugins"
export MARKET_ALLOWLIST="$ALLOW"
export SKIP_PIN_CHECK=1
export FORCE=0

echo "==> 先拉回鼎泰线上历史（仅合并两包相关文件）…"
ssh -i "$SSH_KEY" "$SSH_HOST" "mkdir -p '$REMOTE_ROOT/artifacts' '$REMOTE_ROOT/npm'"
# 只拉两包相关 tgz / npm，避免把误进鼎泰目录的中软包带回来冲发现页
rsync -az -e "ssh -i $SSH_KEY" \
  --include='zhongruan-dsh-esc-*.tgz' \
  --include='zhongruan-dsh-device-assist-*.tgz' \
  --exclude='*' \
  "$SSH_HOST:$REMOTE_ROOT/artifacts/" "$JXDT_REG/artifacts/" || true
rsync -az -e "ssh -i $SSH_KEY" \
  --include='@zhongruan/' --include='@zhongruan/dsh-esc/***' --include='@zhongruan/dsh-device-assist/***' \
  --exclude='*' \
  "$SSH_HOST:$REMOTE_ROOT/npm/" "$JXDT_REG/npm/" || true

# 确保最新两包在
cp -f "$ROOT/company-registry/artifacts/$ESC_TGZ" "$JXDT_REG/artifacts/"
cp -f "$ROOT/company-registry/artifacts/$ASSIST_TGZ" "$JXDT_REG/artifacts/"

echo "==> 生成鼎泰 plugins.json（白名单仅 2 包）…"
REGISTRY_CONFIG="$JXDT_REG/config.env" REG_DIR="$JXDT_REG" MARKET_ALLOWLIST="$ALLOW" \
  "$ROOT/scripts/internal-market/generate-registry.sh"

python3 - "$JXDT_REG" <<'PY'
import json, sys
from pathlib import Path
reg = Path(sys.argv[1])
doc = json.loads((reg / "plugins.json").read_text(encoding="utf-8"))
names = [p.get("name") for p in (doc.get("plugins") or [])]
want = ["@zhongruan/dsh-esc", "@zhongruan/dsh-device-assist"]
if sorted(names) != sorted(want):
    raise SystemExit(f"生成结果不是仅两包: {names}")
vers = {p["name"]: p["version"] for p in doc["plugins"]}
if vers.get("@zhongruan/dsh-esc") != "0.1.93":
    raise SystemExit(f"esc 版本不对: {vers}")
if vers.get("@zhongruan/dsh-device-assist") != "0.4.16":
    raise SystemExit(f"device-assist 版本不对: {vers}")
doc["title"] = {"zh": "江西鼎泰插件市场", "en": "jxdt DSH plugins"}
doc["name"] = "jxdt-dsh-plugins"
(reg / "plugins.json").write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print("本地鼎泰目录校验 OK:", vers)
PY

echo "==> 推送到鼎泰目录（--delete，但本地已仅两包）…"
rsync -az -e "ssh -i $SSH_KEY" "$JXDT_REG/plugins.json" "$SSH_HOST:$REMOTE_ROOT/plugins.json"
rsync -az -e "ssh -i $SSH_KEY" --delete "$JXDT_REG/artifacts/" "$SSH_HOST:$REMOTE_ROOT/artifacts/"
rsync -az -e "ssh -i $SSH_KEY" --delete "$JXDT_REG/npm/" "$SSH_HOST:$REMOTE_ROOT/npm/"

echo "==> 核对鼎泰市场…"
curl -sS "$DSHM_REGISTRY_URL" | python3 -c '
import json,sys
d=json.load(sys.stdin)
ps=d.get("plugins") or []
print("jxdt count", len(ps), "title", (d.get("title") or {}).get("zh"))
for p in ps:
    print(" ", p.get("name"), p.get("version"))
want={"@zhongruan/dsh-esc":"0.1.93","@zhongruan/dsh-device-assist":"0.4.16"}
got={p["name"]:p["version"] for p in ps}
if set(got)!=set(want):
    raise SystemExit(f"插件集合不对: {got}")
for n,v in want.items():
    if got.get(n)!=v:
        raise SystemExit(f"{n} 版本不对: {got.get(n)} != {v}")
print("鼎泰市场两包版本 OK")
'

echo "==> 核对中软市场未被改乱…"
curl -sS "http://175.178.238.31/dsh-plugins/plugins.json" | python3 -c '
import json,sys
d=json.load(sys.stdin)
ps=d.get("plugins") or []
print("zhongruan count", len(ps))
if len(ps) != 11:
    raise SystemExit(f"中软市场数量异常: {len(ps)}")
m={p["name"]:p["version"] for p in ps}
assert m.get("@zhongruan/dsh-esc")=="0.1.93"
assert m.get("@zhongruan/dsh-device-assist")=="0.4.16"
print("中软市场仍为 11 包，两包 latest 未动")
'

echo "完成：鼎泰 ↔ 仅 esc@0.1.93 + device-assist@0.4.16；中软共用市场未改。"
