const crypto = require("crypto");
const jwt = require("jsonwebtoken");

/**
 * Generate a JWT access token for a given user ID
 * @param {string} id - MongoDB User _id
 * @returns {string} JWT access token
 */
const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || "7d",
  });
};

/**
 * Generate a cryptographically random opaque refresh token
 * @returns {string} Raw refresh token
 */
generateToken.generateRefreshToken = () => {
  return crypto.randomBytes(48).toString("hex");
};

/**
 * Hash a refresh token using SHA-256 before storing in MongoDB
 * @param {string} token
 * @returns {string} SHA-256 hex digest
 */
generateToken.hashToken = (token) => {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
};

module.exports = generateToken;
