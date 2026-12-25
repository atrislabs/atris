'use strict';

function textReceipt(order) {
  const total = order.items.reduce((sum, item) => sum + item.cents * item.count, 0);
  return `Thanks ${order.name}! You paid $${(total / 100).toFixed(2)}.`;
}

module.exports = { textReceipt };
