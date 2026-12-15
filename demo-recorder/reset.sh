#!/bin/bash
pkill -f "node serve.js"; pkill -f "harness.js"; sleep 0.5
rm -rf work && mkdir work && cp -r ../lion-city-mart work/ && rm -rf work/lion-city-mart/.localpilot
(node harness.js > /tmp/h.log 2>&1 &) ; sleep 2; cat /tmp/h.log
