import { expect, test, type Page } from "@playwright/test";

import { MAIL_APP_URL, SMTP_STUB_HTTP_PORT } from "./env";
import { totp } from "./totp";

// Someone's own account, from sign-up to a second step at sign-in (#7204,
// #7839, #7209, #7838), on the copy of the app that sends mail.
test.use({ baseURL: MAIL_APP_URL });

const email = `account-${Date.now()}@example.com`;

async function linkFromMail(path: string): Promise<string> {
  let link: string | undefined;
  await expect
    .poll(async () => {
      const res = await fetch(`http://127.0.0.1:${SMTP_STUB_HTTP_PORT}/mails?to=${email}`);
      const mails = (await res.json()) as { text: string }[];
      link = new RegExp(`${MAIL_APP_URL}/${path}[^\\s"<]*`).exec(mails.at(-1)?.text ?? "")?.[0];
      return link;
    })
    .toBeTruthy();
  return link!;
}

async function signIn(page: Page, password: string) {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  // Production builds take three sign-ins in ten seconds from one address.
  await expect(async () => {
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).not.toHaveURL(/\/sign-in/, { timeout: 3_000 });
  }).toPass({ timeout: 40_000 });
}

test("a confirmed address, a changed and a forgotten password, a second step", async ({
  page,
  browser,
}) => {
  test.setTimeout(200_000);

  await page.goto("/sign-up");
  await page.getByLabel("Your name").fill("Account Test");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("first password");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Check your mail" })).toBeVisible();

  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("first password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "confirm your email" })).toBeVisible();

  await page.goto(await linkFromMail("verify-email"));
  await page.getByRole("button", { name: "Confirm my address" }).click();
  await expect(page.getByRole("heading", { name: "Email address confirmed" })).toBeVisible();
  await signIn(page, "first password");
  // A new account starts with its business.
  await page.getByLabel("Business name").fill("Account Test Studio");
  await page.getByLabel("Base currency").fill("EUR");
  await page.getByRole("button", { name: /create/i }).click();
  await expect(page).not.toHaveURL(/onboarding/);

  const other = await browser.newPage({ baseURL: MAIL_APP_URL });
  await signIn(other, "first password");

  await page.goto("/settings/account");
  await expect(page.getByTestId("session-row")).toHaveCount(2);
  await page.getByLabel("Current password").fill("not my password");
  await page.getByLabel("New password").fill("second password");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("The current password is not right")).toBeVisible();
  await page.getByLabel("Current password").fill("first password");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed.")).toBeVisible();
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await other.goto("/settings/account");
  await expect(other).toHaveURL(/\/sign-in/);

  await other.getByRole("link", { name: "Forgot password?" }).click();
  await other.getByLabel("Email").fill(email);
  await other.getByRole("button", { name: "Send the link" }).click();
  await expect(other.getByRole("heading", { name: "Check your mail" })).toBeVisible();
  const resetLink = await linkFromMail("reset-password");
  await other.goto(resetLink);
  await other.getByLabel("New password").fill("third password");
  await other.getByRole("button", { name: "Save password" }).click();
  await expect(other.getByRole("heading", { name: "Password changed" })).toBeVisible();

  // Signed out everywhere, and the link is used up.
  await page.goto("/settings/account");
  await expect(page).toHaveURL(/\/sign-in/);
  await page.goto(resetLink);
  await page.getByLabel("New password").fill("fourth password");
  await page.getByRole("button", { name: "Save password" }).click();
  await expect(page.getByRole("heading", { name: "This link no longer works" })).toBeVisible();
  await signIn(page, "third password");

  await page.goto("/settings/account");
  await page.getByLabel("Your password").fill("third password");
  await page.getByRole("button", { name: "Set up" }).click();
  await expect(page.getByRole("img", { name: /QR code/ })).toBeVisible();
  const key = (await page.getByTestId("second-step-key").textContent())!.trim();
  await page.getByLabel("Code from the app").fill(totp(key));
  await page.getByRole("button", { name: "Turn on" }).click();
  await expect(page.getByTestId("recovery-codes").getByRole("listitem")).toHaveCount(10);
  const recoveryCode = (await page.getByTestId("recovery-codes").getByRole("listitem").first().textContent())!;
  await page.getByRole("button", { name: "I have saved them" }).click();
  await expect(page.getByRole("button", { name: "Turn off" })).toBeVisible();

  await other.goto("/sign-in");
  await other.getByLabel("Email").fill(email);
  await other.getByLabel("Password").fill("third password");
  await expect(async () => {
    await other.getByRole("button", { name: "Sign in" }).click();
    await expect(other.getByRole("heading", { name: "One more step" })).toBeVisible();
  }).toPass({ timeout: 40_000 });
  await other.goto("/settings/account");
  await expect(other).toHaveURL(/\/sign-in/);

  await other.getByLabel("Email").fill(email);
  await other.getByLabel("Password").fill("third password");
  await expect(async () => {
    await other.getByRole("button", { name: "Sign in" }).click();
    await expect(other.getByRole("heading", { name: "One more step" })).toBeVisible();
  }).toPass({ timeout: 40_000 });
  await other.getByRole("button", { name: "Use a recovery code" }).click();
  await other.getByLabel("Recovery code").fill(recoveryCode);
  await other.getByRole("button", { name: "Sign in" }).click();
  await expect(other).not.toHaveURL(/\/sign-in/);
  await other.close();
});

test("without mail there is no password link", async ({ page }) => {
  const plain = `http://localhost:${process.env.E2E_PORT ?? 3100}`;
  await page.goto(`${plain}/sign-in`);
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Forgot password?" })).toHaveCount(0);
  expect((await page.goto(`${plain}/forgot-password`))?.status()).toBe(404);
});
