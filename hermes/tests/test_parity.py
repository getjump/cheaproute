import unittest

from support import load_fixture, run_case


class ParityTest(unittest.TestCase):
    """The Python engine must decide exactly like the JavaScript engine."""

    def test_cases(self):
        fixture = load_fixture()
        self.assertGreater(len(fixture["cases"]), 10)
        for case in fixture["cases"]:
            with self.subTest(case["name"]):
                self.assertEqual(run_case(case), case["expect"])


if __name__ == "__main__":
    unittest.main()
