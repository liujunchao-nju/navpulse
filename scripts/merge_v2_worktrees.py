#!/usr/bin/env python3
"""四方并行成果按严格白名单合并回主仓库（绝不用 git checkout/reset 覆盖未合并改动）
只复制白名单目录/文件，过滤 node_modules/.git/.wrangler/截图与临时缓存；pages-sync/lib 只补缺不覆盖主控预置文件。
"""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(r"D:/workbuddy/2027-01-01-11-16-05")
BASE = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp")

Q_CORE = BASE / "wt_qoder_core"
SERVER = BASE / "wt_codex_server"
COLLECTOR = BASE / "wt_qoder_collector"
UI = BASE / "wt_qoder_ui"

IGNORE_NAMES = {"node_modules", ".git", ".wrangler", "__pycache__", ".DS_Store", "artifacts"}


def ignore_fn(src, names):
    out = []
    for n in names:
        if n in IGNORE_NAMES or n.endswith(".png") or n.endswith(".log"):
            out.append(n)
    return out


def copy_tree(src_dir: Path, dst_dir: Path):
    if not src_dir.exists():
        raise FileNotFoundError(f"Missing source dir: {src_dir}")
    dst_dir.mkdir(parents=True, exist_ok=True)
    count = 0
    for p in src_dir.rglob("*"):
        rel = p.relative_to(src_dir)
        if any(part in IGNORE_NAMES for part in rel.parts):
            continue
        if p.suffix in (".png", ".jpg", ".log"):
            continue
        target = dst_dir / rel
        if p.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(p, target)
            count += 1
    print(f"copied {count} files: {src_dir} -> {dst_dir}")


def copy_file(src_file: Path, dst_file: Path):
    if not src_file.exists():
        raise FileNotFoundError(f"Missing source file: {src_file}")
    dst_file.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src_file, dst_file)
    print(f"copied file: {src_file.name} -> {dst_file.relative_to(ROOT)}")


def main():
    # 安全检查：临时 stub 检测（ui-builder 可能在 src/core 写了 mock，我们根本不拷 src/core 从 UI 树）
    print("== 1. 合并 Qoder 核心/存储/同步客户端（src/core, src/storage, src/sync, tests/node） ==")
    for sub in ["src/core", "src/storage", "src/sync", "tests/node"]:
        copy_tree(Q_CORE / sub, ROOT / sub)
    if (Q_CORE / "src/core/README_CORE.md").exists():
        pass  # 已随目录拷贝

    print("== 2. 合并 D1 服务端（pages-sync 入口/schema/wrangler、补缺 lib、tests/worker） ==")
    copy_file(SERVER / "pages-sync/schema_d1.sql", ROOT / "pages-sync/schema_d1.sql")
    copy_file(SERVER / "pages-sync/wrangler.toml", ROOT / "pages-sync/wrangler.toml")
    fdir = SERVER / "pages-sync/functions"
    func_js = [p for p in fdir.glob("*.js")]
    extra_route_js = [p.name for p in func_js if p.name != "[[path]].js"]
    if extra_route_js:
        print("WARNING 发现 functions/ 下除 [[path]].js 外的路由文件（Pages 会各自暴露路由）:", extra_route_js)
    copy_tree(fdir, ROOT / "pages-sync/functions")

    # lib 补缺：主控预置的 webpush/shardsBridge/pushApi 不覆盖
    server_lib = SERVER / "pages-sync/lib"
    if server_lib.exists():
        for f in server_lib.glob("*.js"):
            dest = ROOT / "pages-sync/lib" / f.name
            if f.name in ("webpush.js", "shardsBridge.js", "pushApi.js"):
                # 若内容不同以主控为准（主控已测 RFC 向量），跳过覆盖
                if f.read_bytes() != dest.read_bytes():
                    print(f"skip overwrite main-controlled lib file: {f.name}")
                continue
            shutil.copy2(f, dest)
            print(f"copied new lib module: {f.name}")

    copy_tree(SERVER / "tests/worker", ROOT / "tests/worker")

    print("== 3. 合并纯云端采集 Worker（collector-worker/**，过滤缓存与临时截图） ==")
    copy_tree(COLLECTOR / "collector-worker", ROOT / "collector-worker")

    print("== 4. 合并 Vue UI 白名单（src/views, src/components, src/styles, app/index.html, app/main.js） ==")
    for sub in ["src/views", "src/components", "src/styles"]:
        # 直接复制覆盖（不使用 rmtree），避免任何目录删除风险
        copy_tree(UI / sub, ROOT / sub)
    copy_file(UI / "app/index.html", ROOT / "app/index.html")
    copy_file(UI / "app/main.js", ROOT / "app/main.js")

    print("\n== 5. 运行跨模块契约自动核验 scripts/verify_v2_contracts.mjs ==")
    p = subprocess.run(["node", str(ROOT / "scripts/verify_v2_contracts.mjs")], cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace")
    print(p.stdout)
    print(p.stderr)
    print("Contract verify exit code:", p.returncode)
    sys.exit(p.returncode)


if __name__ == "__main__":
    main()
