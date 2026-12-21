#!/usr/bin/env python3
"""Compare this package's major.minor with the reference's latest major.minor on PyPI.

Exit 0 when equal, 10 when the reference is ahead (the port has to catch up),
1 when the port is ahead of the reference or the lookup failed. The patch
component is the port's own and is not compared.

usage: check_reference_version.py [package.json]
"""
import json
import sys
import urllib.request

REFERENCE = "claude-chatter"


def series(version):
    major, minor = version.split(".")[:2]
    return int(major), int(minor)


path = sys.argv[1] if len(sys.argv) > 1 else "package.json"
with open(path) as fh:
    port = json.load(fh)["version"]
with urllib.request.urlopen("https://pypi.org/pypi/%s/json" % REFERENCE, timeout=30) as resp:
    ref = json.load(resp)["info"]["version"]

print("port %s, reference %s" % (port, ref))
if series(port) > series(ref):
    print("The port is ahead of the reference: release the reference first.", file=sys.stderr)
    sys.exit(1)
if series(port) < series(ref):
    print("The reference is at a newer major.minor: port it, then release with a 'Release-As: %d.%d.0' footer." % series(ref))
    sys.exit(10)
