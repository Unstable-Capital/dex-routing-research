#!/bin/bash
# idea#5: partition adapters across N=2 worker processes, run concurrently, measure wall.
cd "$(dirname -- "$0")"
RANGE=${RANGE:-1000}; REFILTER=${REFILTER:-100}
: > /tmp/idea5_A.txt; : > /tmp/idea5_B.txt
START=$(date +%s)
# worker A: the 3 V3 adapters (expensive per-event tick math). worker B: the 7 V2 adapters.
ADAPTER_KEYS=UniswapV3,PancakeswapV3,SushiSwapV3 RANGE=$RANGE REFILTER=$REFILTER RF=/tmp/idea5_A.txt npx tsx bench_universe.mjs >/dev/null 2>&1 &
PA=$!
ADAPTER_KEYS=UniswapV2,SushiSwap,ShibaSwap,Verse,DefiSwap,RingV2,Supernova RANGE=$RANGE REFILTER=$REFILTER RF=/tmp/idea5_B.txt npx tsx bench_universe.mjs >/dev/null 2>&1 &
PB=$!
wait $PA; wait $PB
WALL=$(( $(date +%s) - START ))
echo "worker A (V3): $(grep -a 'TOTAL' /tmp/idea5_A.txt | tail -1)"
echo "worker B (V2): $(grep -a 'TOTAL' /tmp/idea5_B.txt | tail -1)"
echo "WALL (both concurrent): ${WALL}s"
