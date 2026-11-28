// Local dev entry (Vercel uses api/index.js instead).
const app = require("./app");

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`facebook-automation-agent listening on :${port}`);
});
