version     = "0.1.0"
author      = "Softmax"
description = "Nim client for the Softmax-hosted AIDE workspace relay"
license     = "MIT"

srcDir = "src"

requires "nim >= 2.2.0"
# The network is windy's: a plain WebSocket and HTTP requests.
requires "windy"
