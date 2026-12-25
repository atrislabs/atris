set -eu
sh "$BENCH_TASK_DIR/solution.sh"
sed 's/, "words.js"//' package.json > next && mv next package.json
