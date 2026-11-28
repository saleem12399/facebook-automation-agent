// Vercel serverless entry — plain JavaScript, no build step.
// The Express app lives in src/app.js; this file only re-exports it.
// Static files in public/ are served directly by Vercel (static files win
// over the catch-all rewrite in vercel.json).
const app = require("../src/app.js");

module.exports = (req, res) => app(req, res);
