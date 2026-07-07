#!/usr/bin/env bash
# İnce sarmalayıcı — asıl kurulum cross-platform: node setup.mjs
exec node "$(dirname "$0")/setup.mjs" "$@"
