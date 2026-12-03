"""Offline integrity checks for the written review item and Git excerpt."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import patch_review
import preview


class PatchReviewTests(unittest.TestCase):
    def setUp(self):
        self.challenge = json.loads(preview.challenge_bytes("1" * 40))

    def test_pinned_review_binds_item_rubric_original_and_candidate(self):
        review = patch_review.load_review(self.challenge)
        self.assertEqual(review["app_revision"], "1" * 40)
        self.assertEqual(review["original_commit"], self.challenge["commit"])
        self.assertEqual(review["item_id"], "category-patch-review@2")
        self.assertEqual(review["rubric_id"], "category-patch-review-rubric@2")
        self.assertEqual(review["item_sha256"], patch_review.digest(patch_review.ITEM_FILE.read_bytes()))
        canonical = json.dumps(review["rubric"], sort_keys=True, separators=(",", ":")).encode("utf-8")
        self.assertEqual(review["rubric_sha256"], patch_review.digest(canonical))
        source = review["source"]
        lines = source["excerpt"].encode("utf-8").splitlines(keepends=True)
        self.assertEqual(len(lines), 9)
        self.assertTrue(lines[0].startswith(b"def category_totals"))
        self.assertEqual(lines[5].strip(), b"if pair not in seen:")
        self.assertEqual(patch_review.digest(b"".join(lines[4:8])), patch_review.FOCUS_SHA256)
        self.assertEqual(patch_review.digest(b"".join(lines)), patch_review.EXCERPT_SHA256)
        self.assertEqual(review["fixture"]["sha256"], source["sha256"])
        self.assertNotIn("repeated-pair", json.dumps(review))

    def test_practice_key_follows_distinct_pairs_and_required_sum(self):
        review = patch_review.load_review(self.challenge)

        def totals(records, category):
            amounts = [amount for name, amount in records if name == category]
            return [sum(set(amounts)), sum(amounts)]

        self.assertEqual(review["rubric"]["prediction"], totals(review["prediction_input"], "bolts"))
        original = review["transfer_input"]
        changed = [entry if i != 1 else ["wire", entry[1]] for i, entry in enumerate(original)]
        self.assertEqual(review["rubric"]["transfer"], totals(original, "wire") + totals(changed, "wire"))

    def test_bad_pins_and_missing_original_fail_closed(self):
        self.assertIsNone(patch_review.load_review(None))
        self.assertIsNone(patch_review.load_review({**self.challenge, "commit": "2" * 40}))
        for name in ("ITEM_SHA256", "RUBRIC_SHA256", "SOURCE_SHA256", "FOCUS_SHA256", "EXCERPT_SHA256"):
            with self.subTest(pin=name), patch.object(patch_review, name, "0" * 64):
                self.assertIsNone(patch_review.load_review(self.challenge))
        with TemporaryDirectory() as directory, patch.object(
            patch_review, "ITEM_FILE", Path(directory) / "missing.json",
        ):
            self.assertIsNone(patch_review.load_review(self.challenge))


if __name__ == "__main__":
    unittest.main()
