version     = "0.1.0"
author      = "Softmax"
description = "Nim client for the Softmax-hosted AIDE workspace relay"
license     = "MIT"

srcDir = "src"

requires "nim >= 2.2.0"
# The network is windy's: HTTP requests, and a WebSocket that offers a
# subprotocol, which windy has from commit 87232f3 on
# (https://github.com/treeform/windy/pull/221).
requires "windy"
