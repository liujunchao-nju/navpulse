import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "app"))

# 必须在导入任何 app 模块之前指定临时数据目录，绝不触碰用户正式账本
_TMP_DATA = Path(tempfile.mkdtemp(prefix="navpulse_pytest_"))
os.environ["NAVPULSE_DATA_DIR"] = str(_TMP_DATA)
os.environ["NAVPULSE_DATABASE_URL"] = f"sqlite:///{(_TMP_DATA / 'test.db').as_posix()}"
os.environ["NAVPULSE_ENABLE_SCHEDULER"] = "0"
