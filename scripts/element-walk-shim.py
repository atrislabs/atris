#!/usr/bin/env python3
"""Install as atris/bin/element-walk.py on hosts that use the Python entry point."""
import os
import sys

args = list(sys.argv[1:])
if args and args[0] == "prefetch" and "--json" not in args:
    args.append("--json")
os.execvp("atris", ["atris", "element", "walk", *args])
