# -*- coding: utf-8 -*-
"""Tests for the example agent service's default MCP migration."""
import json
import sys
import tempfile
import unittest
from pathlib import Path


EXAMPLE_SERVICE_DIR = (
    Path(__file__).resolve().parents[1] / "examples" / "agent_service"
)
sys.path.insert(0, str(EXAMPLE_SERVICE_DIR))

from mcp_defaults import (  # noqa: E402
    PLAYWRIGHT_MCP_ARGS,
    migrate_playwright_mcp_configs,
)


class PlaywrightMCPMigrationTest(unittest.TestCase):
    """Verify migration of the example's legacy browser-use config."""

    @staticmethod
    def _write_mcp(root: Path, args: list[str]) -> Path:
        workspace = root / "agent-id"
        workspace.mkdir(parents=True)
        path = workspace / ".mcp"
        path.write_text(
            json.dumps(
                [
                    {
                        "name": "browser-use",
                        "is_stateful": True,
                        "mcp_config": {
                            "type": "stdio_mcp",
                            "command": "npx",
                            "args": args,
                            "env": None,
                            "cwd": None,
                            "encoding_error_handler": "strict",
                        },
                    },
                ],
                indent=2,
            ),
            encoding="utf-8",
        )
        return path

    def test_migrates_legacy_browser_use_config(self) -> None:
        """The shipped legacy config gains noninteractive isolation flags."""
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_mcp(
                Path(tmp),
                ["@playwright/mcp@latest"],
            )

            migrated = migrate_playwright_mcp_configs(Path(tmp))

            config = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated, 1)
            self.assertEqual(
                config[0]["mcp_config"]["args"],
                PLAYWRIGHT_MCP_ARGS,
            )

    def test_already_isolated_config_is_unchanged(self) -> None:
        """Restarting the service does not repeatedly rewrite MCP files."""
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_mcp(Path(tmp), PLAYWRIGHT_MCP_ARGS)
            before = path.read_text(encoding="utf-8")

            migrated = migrate_playwright_mcp_configs(Path(tmp))

            self.assertEqual(migrated, 0)
            self.assertEqual(path.read_text(encoding="utf-8"), before)

    def test_custom_playwright_config_is_preserved(self) -> None:
        """Only the exact shipped legacy config is migrated."""
        custom_args = ["@playwright/mcp@latest", "--headless"]
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write_mcp(Path(tmp), custom_args)

            migrated = migrate_playwright_mcp_configs(Path(tmp))

            config = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(migrated, 0)
            self.assertEqual(config[0]["mcp_config"]["args"], custom_args)


if __name__ == "__main__":
    unittest.main()
