import { test, expect } from "@playwright/test";
const origin = "https://localhost:8446";
async function login(playwright, name) {
  const r = await playwright.request.newContext({
    baseURL: origin + "/api/",
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { Origin: origin },
  });
  const auth = await r.post("auth/login", {
    data: { email: name + "@relay.test", password: process.env.DEMO_PASSWORD },
  });
  expect(auth.status()).toBe(200);
  const { csrf, memberships } = await (await r.get("me")).json();
  async function call(
    path,
    method = "GET",
    data,
    version,
    key = crypto.randomUUID(),
    index = 0,
  ) {
    const res = await r.fetch(
      "workspaces/" + memberships[index].w + "/" + path,
      {
        method,
        data,
        headers: {
          "X-CSRF-Token": csrf,
          "Idempotency-Key": key,
          ...(version ? { "If-Match": '"' + version + '"' } : {}),
        },
      },
    );
    return {
      status: res.status(),
      body: await res.json(),
      trace: res.headers()["x-trace-id"],
    };
  }
  return call;
}
test("claims, visibility, replay, notifications and lifecycle", async ({
  playwright,
}) => {
  const [customer, a, b, manager] = await Promise.all(
    ["lena", "maya", "theo", "noah"].map((n) => login(playwright, n)),
  );
  const teams = (await customer("teams")).body;
  const create = await customer("tickets", "POST", {
    title: "Monthly report",
    body: "Please check this export.",
    team_id: teams[0].id,
    priority: "P2",
  });
  expect(create.status).toBe(201);
  const path = "tickets/" + create.body.id;
  const agents = [a, b],
    key = crypto.randomUUID();
  const results = await Promise.all(
    agents.map((agent) => agent(path + "/claim", "POST", {}, 1, key)),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = agents[results.findIndex((r) => r.status === 200)];
  expect((await winner(path + "/claim", "POST", {}, 1, key)).body.version).toBe(
    2,
  );
  const note = await winner(
    path + "/messages",
    "POST",
    { visibility: "internal", body: "restricted sample" },
    2,
  );
  expect(note.status).toBe(201);
  expect((await winner(path + "/resolve", "POST", {}, 3)).status).toBe(409);
  const reply = await winner(
    path + "/messages",
    "POST",
    { visibility: "public", body: "Ready to download." },
    3,
  );
  expect(reply.status).toBe(201);
  const done = await winner(path + "/resolve", "POST", {}, 4);
  expect(done.body.version).toBe(5);
  console.log(
    "Baseline traces",
    [create, ...results, note, reply, done].map((r) => r.trace),
  );
  const visible = await customer(path);
  expect(visible.body.messages).toHaveLength(2);
  expect(JSON.stringify(visible)).not.toContain("restricted sample");
  expect(
    (await a(path, "GET", undefined, undefined, undefined, 1)).status,
  ).toBe(404);
  expect((await customer("summary")).status).toBe(403);
  expect((await manager("summary")).status).toBe(200);
  expect((await manager("summary")).status).toBe(200);
  await expect
    .poll(
      async () =>
        (await customer("notices")).body.filter((n) => n.id === create.body.id)
          .length,
      { timeout: 12000 },
    )
    .toBe(1);
  expect((await customer(path + "/reopen", "POST", {}, 5)).body.cycle).toBe(2);
});
for (const width of [390, 1280])
  test("portal, inbox and reports " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const click = (name) =>
      page.getByRole("button", { name, exact: true }).click();
    const title = "Account access " + Date.now();
    for (const [user, role] of [
      ["lena", "customer"],
      ["maya", "agent"],
      ["noah", "manager"],
    ]) {
      await page.getByLabel("Email address").fill(user + "@relay.test");
      await page.getByLabel("Password").fill(process.env.DEMO_PASSWORD);
      await click("Sign in →");
      await page.getByRole("button", { name: /Harbor/ }).click();
      if (role === "customer") {
        await click("＋ New ticket");
        await page.getByLabel("Subject").fill(title);
        await page
          .getByLabel("Description")
          .fill("Could you help with sign in?");
        await click("Create ticket");
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
      } else if (role === "agent") {
        await page.getByText(title, { exact: true }).first().click();
        await click("Claim ticket");
        await page.getByLabel("Message").fill("I will take a look.");
        await click("Send reply");
        await expect(
          page.locator(".message p").filter({ hasText: "I will take a look." }),
        ).toBeVisible();
      } else {
        await click("Reports");
        await expect(page.getByText("Recent activity")).toBeVisible();
      }
      await page.screenshot({ path: "docs/" + role + "-" + width + ".png" });
      await click("Sign out");
    }
  });
