import os
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path


def desktop_mode() -> bool:
    return bool(getattr(sys, "frozen", False) or os.getenv("DESKTOP_BRIDGE_MODE") == "1")


def bundled_resources() -> Path:
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


@dataclass(frozen=True)
class AppPaths:
    resources: Path
    data: Path

    @classmethod
    def resolve(cls) -> "AppPaths":
        override = os.getenv("DOUYIN_DATA_DIR")
        if override:
            data = Path(override).expanduser()
        elif getattr(sys, "frozen", False):
            if sys.platform == "darwin":
                base = Path.home() / "Library" / "Application Support"
            elif sys.platform == "win32":
                base = Path(os.getenv("APPDATA") or Path.home() / "AppData" / "Roaming")
            else:
                base = Path.home() / ".local" / "share"
            data = base / "DouyinBarrageMini"
        else:
            data = Path.cwd()
        # Keep repository /app mounts working, while also finding packaged assets
        # when Finder or the sidecar launcher starts from a different directory.
        return cls(bundled_resources(), data.resolve())

    def initialize(self) -> None:
        self.data.mkdir(parents=True, exist_ok=True)
        for name in ("pitch.txt", "knowledge.txt"):
            target = self.data / name
            source = self.resources / name
            if not target.exists() and source.is_file():
                try:
                    with source.open("rb") as template, target.open("xb") as copy:
                        shutil.copyfileobj(template, copy)
                except FileExistsError:
                    pass
