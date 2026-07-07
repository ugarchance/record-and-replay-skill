#!/usr/bin/env bash
# İnce sarmalayıcı — asıl sürücü cross-platform: node desktop-record.mjs
exec node "$(dirname "$0")/desktop-record.mjs" "$@"
