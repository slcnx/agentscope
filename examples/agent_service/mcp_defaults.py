# -*- coding: utf-8 -*-
"""Default MCP configuration and migrations for the example service."""
import json
import logging
import os
import tempfile
from pathlib import Path
from typing import Any


logger = logging.getLogger(__name__)

PLAYWRIGHT_MCP_ARGS = [
    "-y",
    "@playwright/mcp@latest",
    "--isolated",
]

_LEGACY_PLAYWRIGHT_MCP_ARGS = {
    ("@playwright/mcp@latest",),
    ("-y", "@playwright/mcp@latest"),
}


def _is_legacy_playwright_mcp(entry: Any) -> bool:
    """Return whether an entry is the example's shipped legacy config."""
    if not isinstance(entry, dict) or entry.get("name") != "browser-use":
        return False
    config = entry.get("mcp_config")
    if not isinstance(config, dict):
        return False
    return (
        config.get("type") == "stdio_mcp"
        and config.get("command") == "npx"
        and tuple(config.get("args") or ()) in _LEGACY_PLAYWRIGHT_MCP_ARGS
    )


def _write_json_atomically(path: Path, value: Any) -> None:
    """Replace a JSON file without exposing a partially written config."""
    payload = json.dumps(value, indent=2, ensure_ascii=False) + "\n"
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f"{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            tmp.write(payload)
            tmp_path = Path(tmp.name)
        os.replace(tmp_path, path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink()


def migrate_playwright_mcp_configs(workspaces_dir: str | Path) -> int:
    """Upgrade persisted legacy browser-use configs to isolated profiles.

    AgentScope restores an existing workspace's ``.mcp`` file instead of
    re-seeding ``default_mcps``. This targeted migration keeps existing local
    workspaces aligned with the corrected default while preserving any MCP
    configuration that users customized themselves.
    """
    root = Path(workspaces_dir)
    if not root.is_dir():
        return 0

    migrated = 0
    for path in root.glob("*/.mcp"):
        try:
            entries = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(entries, list):
                continue

            changed = False
            for entry in entries:
                if _is_legacy_playwright_mcp(entry):
                    entry["mcp_config"]["args"] = PLAYWRIGHT_MCP_ARGS.copy()
                    changed = True

            if changed:
                _write_json_atomically(path, entries)
                migrated += 1
        except (OSError, ValueError, TypeError) as error:
            logger.warning("Failed to migrate MCP config %s: %s", path, error)

    if migrated:
        logger.info(
            "Migrated %d browser-use MCP workspace config(s) to isolated "
            "Playwright profiles.",
            migrated,
        )
    return migrated
