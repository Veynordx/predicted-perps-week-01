#!/usr/bin/env python3
"""Entrypoint for the Veynord Perp Quant make.fun entry.

The sandbox only needs the predicted.gg bind receipt. This shim validates
PREDICTED.json beside the entry and copies it to the output directory.
Trading itself runs separately in bot.mjs on the entrant machine.
"""

import json
import os
import shutil
import sys
from pathlib import Path


def receipt_path() -> Path:
    override = os.environ.get("MAKEFUN_BOT_DIR")
    base = Path(override) if override else Path(__file__).resolve().parent
    return base / "PREDICTED.json"


def output_path() -> Path:
    chosen = os.environ.get("MAKEFUN_OUTPUT_DIR") or os.environ.get("OUTPUT_DIR")
    return (Path(chosen) if chosen else Path("/output")) / "PREDICTED.json"


def fail(message: str) -> int:
    print(f"perps-entrypoint: {message}", file=sys.stderr)
    return 1


def main() -> int:
    source = receipt_path()
    if not source.is_file():
        return fail("PREDICTED.json is missing; commit the real bind receipt")

    text = source.read_text(encoding="utf-8")
    if "REPLACE_ME" in text:
        return fail("PREDICTED.json still holds template placeholders")

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as error:
        return fail(f"PREDICTED.json is not valid JSON ({error})")

    if not isinstance(parsed, dict) or len(parsed) == 0:
        return fail("PREDICTED.json must be a non-empty JSON object")

    destination = output_path()
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)
    print(f"perps-entrypoint: receipt copied to {destination}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
