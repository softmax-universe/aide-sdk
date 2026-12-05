version     = "0.2.0"
author      = "Softmax"
description = "Nim client for AIDE 2: an app's link to its person's Softmax cogent"
license     = "MIT"

srcDir = "src"

requires "nim >= 2.2.0"
# The network is windy's: HTTP requests, and a WebSocket that offers a
# subprotocol (https://github.com/treeform/windy/pull/221).
requires "windy"
