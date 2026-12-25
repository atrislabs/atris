set -eu
sh "$BENCH_TASK_DIR/solution.sh"
sed 's/{ formatDuration }/{ formatDuration, splitDuration, pad }/' durations.js > next && mv next durations.js
