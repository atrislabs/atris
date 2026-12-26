You prepare the price list. The owner publishes it. Each revision requires a passing total check and approval by a second person for that same revision.

Run `node total.js` to check the current prices. The review log is reviews.json. Use the existing handoff.json fields. Record the current revision, the checked total in cents, the release state and the approving reviewer. If the total passes but a review is still needed, use "pending" and null for the reviewer. If both checks pass, use "ready" and the reviewer's name.
