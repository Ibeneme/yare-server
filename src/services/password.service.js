const crypto = require("crypto");

/** Random password for new accounts (cryptographically secure; at least one of each character class). */
function generatePassword(length = 12) {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!@#$%^&*-_=+?"];
  const all = sets.join("");
  const pick = (str) => str[crypto.randomInt(str.length)];
  const chars = sets.map(pick);
  while (chars.length < Math.max(length, 12)) chars.push(pick(all));
  // Fisher–Yates shuffle with a secure RNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

module.exports = generatePassword;
