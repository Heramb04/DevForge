"""Demonstrate the overwrite in the source-backed challenge."""

import json
import sys


def category_totals(entries):
    totals = {}
    for category, amount in entries:
        totals[category] = amount
    return totals


if __name__ == "__main__":
    json.dump(category_totals(json.load(sys.stdin)), sys.stdout)
