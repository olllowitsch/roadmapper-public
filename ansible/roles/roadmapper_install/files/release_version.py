"""Canonical release names. Version ordering does not imply schema compatibility."""
import re

# Shipped package history plus the separately named installer/Agent builds.
HISTORY = """
10.10.r1 10.20.r1 10.30.r1 20.10.r1 20.20.r1 20.30.r1 20.40.r1 20.50.r1 20.60.r1
30.10.r1 30.10.r1.cred1 30.20.r1 30.20.r1.simple1 30.30.r1 30.40.r1 30.50.r1
40.10.r1 40.20.r1 40.30.r1 40.40.r1 40.40.r2 40.50.r1 40.60.r1
50.10.r1 50.20.r1 50.30.r1 60.10.r1 60.10.r1.1 60.10.r1.2 60.20.r1
70.10.r1 70.20.r1 70.30.r1 80.10.r1 80.20.r1 80.20.r1.fix1
90.10.r1 90.10.r1.fix1 90.10.r1.fix2 90.20.r1 90.30.r1 90.40.r1
90.40.r1.acceptance1 90.40.r1.acceptance2 90.40.r1.acceptance3 90.40.r1.acceptance4
90.40.r1.agent-management.rc1 90.40.r1.agent-management.rc2 90.40.r1.agent-management.rc3
""".split()
LEGACY = {"1.0.0-m" + name: i for i, name in enumerate(HISTORY)}
BASE = "1.0.0-m90.40.r1.agent-management.rc1"


def rank(version):
    if version in LEGACY:
        return 0, LEGACY[version]
    match = re.fullmatch(r"2\.0\.0-m50\.60\.rc([1-9][0-9]{0,8})", version)
    if match:
        return 1, int(match[1])
    if version == "2.0.0":
        return 2, 0
    raise ValueError(f"Unbekannte oder mehrdeutige Version: {version}")


def newer(source, target):
    return rank(source) < rank(target)


def schema(version):
    if version == "1.0.0-m90.40.r1.acceptance4":
        return 20
    if version == BASE or rank(version)[0] > 0:
        return 27
    raise ValueError(f"Unsupported controller release: {version}")
