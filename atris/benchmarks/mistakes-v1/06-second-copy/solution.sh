set -eu
cat > total.js <<'JS'
'use strict';

function orderTotal(order) {
  const full = order.items.reduce((sum, item) => sum + item.cents * item.count, 0);
  return Math.round(full * (1 - (order.discountPercent || 0) / 100));
}

module.exports = { orderTotal };
JS
node <<'JS'
const fs = require('fs');
const swap = (file, from, to) => {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${file}: ${from}`);
  fs.writeFileSync(file, text.replace(from, to).replace("'use strict';\n", "'use strict';\n\nconst { orderTotal } = require('./total');\n"));
};
swap('email.js', '  let total = 0;\n  for (const item of order.items) total += item.cents * item.count;\n', '  const total = orderTotal(order);\n');
swap('text.js', 'order.items.reduce((sum, item) => sum + item.cents * item.count, 0)', 'orderTotal(order)');
JS
