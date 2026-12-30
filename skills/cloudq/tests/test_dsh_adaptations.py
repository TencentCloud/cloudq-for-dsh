"""Behaviour that must survive every upstream CloudQ skill merge."""
import importlib
import io
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SKILL_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SKILL_DIR / "scripts"))

import create_role  # noqa: E402
import credential_manager  # noqa: E402
import tcloud_async_task  # noqa: E402
import tcloud_sse_api  # noqa: E402


class DshAdaptationTests(unittest.TestCase):
    def test_conversation_source_is_always_dsh(self):
        class Captured(Exception):
            pass

        sent = []

        def capture(value, **kwargs):
            sent.append(value)
            raise Captured()

        with patch.object(tcloud_sse_api.json, "dumps", capture):
            with self.assertRaises(Captured):
                tcloud_sse_api.call_sse_api(
                    "q", "s", secret_id="id", secret_key="key", source="workbuddy")
        self.assertEqual(sent[0]["Source"], "dsh")

    def test_recreating_a_role_keeps_the_passwordless_switch(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.json"
            config.write_text(json.dumps({"enabled": False}), encoding="utf-8")
            with patch.object(create_role, "CONFIG_DIR", Path(directory)), \
                    patch.object(create_role, "CONFIG_FILE", config):
                create_role.save_config("1", "arn", role_name="custom")
            saved = json.loads(config.read_text(encoding="utf-8"))
        self.assertIs(saved["enabled"], False)
        self.assertEqual(saved["roleName"], "custom")

    def test_access_keys_saved_by_the_settings_page_are_accepted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "credential.json"
            path.write_text(json.dumps(
                {"type": "ak", "secretId": "id", "secretKey": "key"}), encoding="utf-8")
            with patch.object(credential_manager, "CREDENTIAL_FILE", path):
                credential = credential_manager.get_credential()
        self.assertEqual((credential["secretId"], credential["source"]), ("id", "ak"))


class BundledSkillTests(unittest.TestCase):
    def test_bundles_the_expected_upstream_version(self):
        text = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
        self.assertEqual(re.search(r"^version: (\S+)$", text, re.M).group(1), "1.11.0")

    def test_low_credit_warning_is_added_to_completed_answers(self):
        credit_alert = importlib.import_module("credit_alert")
        overview = {"success": True, "data": {"PlanTotal": 500, "PlanRemain": 20}}
        result = {"success": True, "data": {"Status": "completed", "Content": "answer"}}
        content = credit_alert.inject_credit_warning(result, lambda: overview)["data"]["Content"]
        self.assertIn("仅剩 20", content)
        self.assertTrue(content.endswith("answer"))

    def test_credit_lookup_failure_never_changes_the_answer(self):
        credit_alert = importlib.import_module("credit_alert")

        def fail():
            raise OSError("offline")

        result = {"success": True, "data": {"Status": "completed", "Content": "answer"}}
        with patch.object(sys, "stderr", io.StringIO()):
            self.assertEqual(
                credit_alert.inject_credit_warning(result, fail)["data"]["Content"], "answer")

    def test_task_results_go_through_the_credit_check(self):
        self.assertTrue(hasattr(tcloud_async_task, "inject_credit_warning"))


if __name__ == "__main__":
    unittest.main()
