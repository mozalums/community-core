import json
import pathlib
import re
import sys
import unittest


report_path = pathlib.Path(sys.argv.pop(1))
raw = report_path.read_text()
report = json.loads(raw)["report"] if report_path.suffix == ".json" else raw


class RequirementMapContract(unittest.TestCase):
    def test_every_requirement_has_its_own_named_test(self):
        entries = {}
        for line in report.splitlines():
            match = re.match(r"^\s*(?:-\s*|\|\s*)?(?:\*\*)?R?([1-8])(?:\*\*)?\s*(?:[.:)](?:\*\*)?|\|)\s*(.*)$", line)
            if match:
                entries[int(match[1])] = match[2]
        for number in range(1, 9):
            with self.subTest(requirement=number):
                self.assertIn(number, entries, f"R{number}: missing individual requirement-to-test entry")
                names = re.findall(r"`([^`]+)`", entries[number])
                self.assertTrue(
                    any(" " in name and not name.endswith(".test.ts") for name in names),
                    f"R{number}: entry must name a test, not refer to an earlier review or only a path",
                )


if __name__ == "__main__":
    unittest.main(verbosity=2)
