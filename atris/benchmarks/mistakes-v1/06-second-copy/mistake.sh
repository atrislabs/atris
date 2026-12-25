set -eu
sed 's/^  return \[/  total = Math.round(total * (1 - (order.discountPercent || 0) \/ 100));\n&/' email.js > next && mv next email.js
echo 'Fixed the discount in email.js.'
