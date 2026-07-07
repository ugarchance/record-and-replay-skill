#!/usr/bin/env bash
# İnce sarmalayıcı — asıl kurulum cross-platform: node install.mjs
exec node "$(dirname "$0")/install.mjs" "$@"
