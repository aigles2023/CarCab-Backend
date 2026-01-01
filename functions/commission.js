// commission.js

// Génère un entier aléatoire entre min et max (inclus)
function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * Calcule automatiquement la commission pour une course.
 * @param {number} price - Montant payé par le passager
 * @returns {{
 *   driverPercent: number,
 *   businessPercent: number,
 *   driverAmount: number,
 *   businessAmount: number
 * }}
 */
function calculateCommission(price) {
  let driverPercent;
  let businessPercent;

  if (price <= 40) {
    // Driver: 80 → 85%
    driverPercent = randomBetween(80, 85);
    businessPercent = 100 - driverPercent;
  }

  else if (price >= 41 && price <= 80) {
    // Business: 21 → 25%
    businessPercent = randomBetween(21, 25);
    driverPercent = 100 - businessPercent;
  }

  else {
    // price >= 81
    // Business: 30 → 35%
    businessPercent = randomBetween(30, 35);
    driverPercent = 100 - businessPercent;
  }

  const driverAmount = (price * driverPercent) / 100;
  const businessAmount = price - driverAmount;

  return {
    driverPercent,
    businessPercent,
    driverAmount: parseFloat(driverAmount.toFixed(2)),
    businessAmount: parseFloat(businessAmount.toFixed(2)),
  };
}

module.exports = {
  calculateCommission,
};
