'use strict';

function emailReceipt(order) {
  let total = 0;
  for (const item of order.items) total += item.cents * item.count;
  return [
    `Hi ${order.name},`,
    ...order.items.map((item) => `${item.count} x ${item.title}`),
    `Total: $${(total / 100).toFixed(2)}`,
  ].join('\n');
}

module.exports = { emailReceipt };
