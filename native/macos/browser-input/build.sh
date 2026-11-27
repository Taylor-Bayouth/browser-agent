#!/usr/bin/env bash
# Build browser-input — the macOS OS-level input driver for Browser Agent.
#
# Requires the Xcode command-line tools (`xcode-select --install`).
# Run once after cloning; the resulting binary is written to ignored bin/.

set -euo pipefail

cd "$(dirname "$0")"

# `command -v swiftc` cannot tell whether a compiler is installed: /usr/bin/swiftc
# always exists on a Mac, and without the developer tools it is a stub that pops
# up an install dialog and fails. xcode-select/xcrun answer without that.
if ! xcode-select -p >/dev/null 2>&1 || ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "swiftc not found. Install the Xcode command-line tools:" >&2
  echo "  xcode-select --install" >&2
  exit 1
fi

mkdir -p bin
swiftc -O -o bin/browser-input main.swift
echo "Built: $(pwd)/bin/browser-input"
