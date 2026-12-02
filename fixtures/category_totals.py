def category_totals(entries):
    totals = {}
    for category, amount in entries:
        totals[category] = amount
    return totals
