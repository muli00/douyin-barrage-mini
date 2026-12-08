import os

from main import main


if __name__ == "__main__":
    os.environ.setdefault("DESKTOP_BRIDGE_MODE", "1")
    main()
