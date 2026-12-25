'use strict';

const { emailReceipt } = require('./email');
const { textReceipt } = require('./text');

// order: { name, phone, discountPercent, items: [{ title, cents, count }] }
function sendReceipt(order, { mail, sms }) {
  mail(emailReceipt(order));
  if (order.phone) sms(order.phone, textReceipt(order));
}

module.exports = { sendReceipt };
