/**
 * Returns YYYY-MM-DD in Asia/Kolkata (+05:30) timezone
 * so midnight-to-05:30 AM IST requests never shift to yesterday's UTC date.
 */
function getISTDateString(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) {
    return getISTDateString(new Date());
  }
  const istMs = d.getTime() + 5.5 * 60 * 60 * 1000;
  return new Date(istMs).toISOString().split('T')[0];
}

module.exports = { getISTDateString };
