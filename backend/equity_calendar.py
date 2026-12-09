"""Scheduled US equity morning sessions for the locally supported archive years."""

from datetime import date, timedelta
from functools import lru_cache


def weekday_in_month(day: date, weekday: int, occurrence: int = 1) -> date:
    return day + timedelta(days=(weekday - day.weekday()) % 7 + 7 * (occurrence - 1))


def observed(day: date) -> date:
    return day + timedelta(days={5: -1, 6: 1}.get(day.weekday(), 0))


def good_friday(year: int) -> date:
    # Gregorian Easter, using the Meeus/Jones/Butcher algorithm.
    century, remainder = divmod(year, 100)
    quarter, leap = divmod(century, 4)
    moon = (19 * (year % 19) + century - quarter - (century - (century + 8) // 25 + 1) // 3 + 15) % 30
    correction = (32 + 2 * leap + 2 * (remainder // 4) - moon - remainder % 4) % 7
    adjust = (year % 19 + 11 * moon + 22 * correction) // 451
    month, day = divmod(moon + correction - 7 * adjust + 114, 31)
    return date(year, month, day + 1) - timedelta(days=2)


@lru_cache
def closures(year: int) -> frozenset[date]:
    new_year = date(year, 1, 1)
    holidays = {
        new_year + timedelta(days=new_year.weekday() == 6),
        weekday_in_month(date(year, 1, 1), 0, 3),
        weekday_in_month(date(year, 2, 1), 0, 3),
        good_friday(year),
        weekday_in_month(date(year, 5, 25), 0),
        observed(date(year, 7, 4)),
        weekday_in_month(date(year, 9, 1), 0),
        weekday_in_month(date(year, 11, 1), 3, 4),
        observed(date(year, 12, 25)),
        date(2012, 10, 29),  # Hurricane Sandy (NYSE/NASDAQ closed)
        date(2012, 10, 30),  # Hurricane Sandy (NYSE/NASDAQ closed)
        date(2018, 12, 5),
        date(2025, 1, 9),
    }
    if year >= 2022:
        holidays.add(observed(date(year, 6, 19)))
    return frozenset(holidays)


def session_close(day: date) -> int:
    if day.weekday() >= 5 or day in closures(day.year):
        return 0
    early = {(7, 3), (12, 24)}
    black_friday = weekday_in_month(date(day.year, 11, 1), 3, 4) + timedelta(days=1)
    return (13 if (day.month, day.day) in early or day == black_friday else 16) * 60
