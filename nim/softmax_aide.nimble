version     = "0.1.0"
author      = "Softmax"
description = "Nim client for the Softmax-hosted AIDE workspace relay"
license     = "MIT"

srcDir = "src"

requires "nim >= 2.2.0"
# The network is windy's. It must be a windy whose openWebSocket takes
# subprotocols and request headers and whose TLS checks the host:
# https://github.com/treeform/windy/pull/220
requires "windy"
