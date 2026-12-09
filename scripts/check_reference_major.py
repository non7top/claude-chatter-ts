#!/usr/bin/env python3
"""Compare this package's major version with the reference's latest major on PyPI.

Exit 0 when equal, 10 when the reference is ahead (the port has to catch up),
1 when the port is ahead of the reference or the lookup failed.

usage: check_reference_major.py [package.json]
"""
import json
import sys
import urllib.request

REFERENCE = "claude-chatter"


def major(version):
    return int(version.split(".")[0])


path = sys.argv[1] if len(sys.argv) > 1 else "package.json"
with open(path) as fh:
    port = json.load(fh)["version"]
with urllib.request.urlopen("https://pypi.org/pypi/%s/json" % REFERENCE, timeout=30) as resp:
    ref = json.load(resp)["info"]["version"]

print("port %s, reference %s" % (port, ref))
if major(port) > major(ref):
    print("The port is ahead of the reference: release the reference major first.", file=sys.stderr)
    sys.exit(1)
if major(port) < major(ref):
    print("The reference is at a newer major: port it, then release with a 'Release-As: %d.0.0' footer." % major(ref))
    sys.exit(10)
