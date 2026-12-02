"""Sum distinct category and amount pairs, dropping repeated pairs."""

import json
import sys


def category_totals(entries):
    totals = {}
    seen = set()
    for category, amount in entries:
        pair = (category, amount)
        if pair not in seen:
            seen.add(pair)
            totals[category] = totals.get(category, 0) + amount
    return totals


if __name__ == "__main__":
    json.dump(category_totals(json.load(sys.stdin)), sys.stdout)
