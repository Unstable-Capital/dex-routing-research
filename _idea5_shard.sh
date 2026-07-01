#!/bin/bash
# idea#5 pool-shard: NSHARD workers, each warms/materializes its hash-shard of ALL pools,
# runs concurrently. Splits the V3 materialize CPU (the Loop-2 bottleneck) across cores.
cd "$(dirname -- "$0")"
RANGE=${RANGE:-10000}; REFILTER=${REFILTER:-1000}; N=${N:-4}
START=$(date +%s); PIDS=()
for ((i=0;i<N;i++)); do
  : > /tmp/shard_$i.txt
  SHARD=$i NSHARD=$N RANGE=$RANGE REFILTER=$REFILTER RF=/tmp/shard_$i.txt npx tsx bench_universe.mjs >/dev/null 2>&1 &
  PIDS+=($!)
done
for p in "${PIDS[@]}"; do wait $p; done
WALL=$(( $(date +%s) - START ))
for ((i=0;i<N;i++)); do echo "shard $i: $(grep -a 'TOTAL' /tmp/shard_$i.txt | tail -1) | segs $(grep -ac 'seg \[' /tmp/shard_$i.txt)"; done
echo "WALL (${N} shards concurrent): ${WALL}s  (single-process Loop-2 = 156.7s)"
