from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules, copy_metadata

root = Path(SPECPATH).resolve().parent
datas = [(str(root / "web"), "web"), (str(root / "proto"), "proto")]
datas += [(str(root / name), ".") for name in ("pitch.txt", "knowledge.txt")]
datas += collect_data_files("certifi") + collect_data_files("edge_tts")
for package in ("edge-tts", "websockets", "openai", "protobuf"):
    datas += copy_metadata(package)

hiddenimports = [
    "uvicorn.loops.asyncio",
    "uvicorn.protocols.http.h11_impl",
    "uvicorn.protocols.websockets.websockets_sansio_impl",
    "uvicorn.lifespan.on",
    "douyin_pb2",
    "kuaishou_pb2",
    "google.protobuf",
    "google._upb._message",
    "certifi",
    "edge_tts",
    "httpx",
    "openai",
    *collect_submodules("websockets"),
]

analysis = Analysis(
    [str(root / "desktop_backend.py")],
    pathex=[str(root)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=["playwright"],
)
archive = PYZ(analysis.pure)
exe = EXE(
    archive,
    analysis.scripts,
    [],
    exclude_binaries=True,
    name="douyin-backend",
    console=True,
    strip=False,
    upx=False,
)
collection = COLLECT(
    exe,
    analysis.binaries,
    analysis.datas,
    name="douyin-backend",
    strip=False,
    upx=False,
)
