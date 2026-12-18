import "./lib/env";
import { createApp } from "./app";

const port = Number(process.env.PORT || 3000);
const app = createApp();
app.listen(port, () => {
  console.log(`backend listening on ${port}`);
});
