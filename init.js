import { writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
writeFileSync(
  ".env",
  [
    "POSTGRES_PASSWORD",
    "RUNTIME_PASSWORD",
    "SESSION_SECRET",
    "ALIAS_SECRET",
    "DEMO_PASSWORD",
  ]
    .map((k) => k + "=" + randomBytes(24).toString("hex"))
    .join("\n") + "\n",
  { flag: "wx", mode: 0o600 },
);
