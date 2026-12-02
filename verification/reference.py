"""Sum every entry, including repeated category and amount pairs."""

import json
import sys


def category_totals(entries):
    totals = {}
    for category, amount in entries:
        totals[category] = totals.get(category, 0) + amount
    return totals


if __name__ == "__main__":
    json.dump(category_totals(json.load(sys.stdin)), sys.stdout)
