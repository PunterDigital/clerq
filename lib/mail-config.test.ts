import { describe, expect, it } from "vitest";

import { isEmailVerificationRequired, mailConfig, mailWarning } from "./mail-config";

const FULL = {
  SMTP_HOST: "smtp.example.com",
  MAIL_FROM: "Clerq <clerq@example.com>",
  BETTER_AUTH_URL: "https://clerq.example.com/",
};

describe("mail settings (#7204)", () => {
  it("is off until host, sender and the app's address are set", () => {
    expect(mailConfig({})).toBeNull();
    for (const key of Object.keys(FULL)) {
      expect(mailConfig({ ...FULL, [key]: "" }), key).toBeNull();
    }
    expect(mailConfig(FULL)).toEqual({
      host: "smtp.example.com",
      port: 587,
      user: null,
      password: null,
      from: "Clerq <clerq@example.com>",
      appUrl: "https://clerq.example.com",
    });
  });

  it("asks for a confirmed address only when switched on, and only with mail", () => {
    const on = { CLERQ_REQUIRE_EMAIL_VERIFICATION: "1" };
    expect(isEmailVerificationRequired(FULL)).toBe(false);
    expect(isEmailVerificationRequired(on)).toBe(false);
    expect(isEmailVerificationRequired({ ...FULL, ...on })).toBe(true);
    expect(
      isEmailVerificationRequired({ ...FULL, CLERQ_REQUIRE_EMAIL_VERIFICATION: "0" }),
    ).toBe(false);
  });

  it("warns about settings that do nothing", () => {
    expect(mailWarning({ BETTER_AUTH_URL: FULL.BETTER_AUTH_URL })).toBeNull();
    expect(mailWarning(FULL)).toBeNull();
    expect(mailWarning({ SMTP_HOST: "smtp.example.com" })).toContain("sends no mail");
    expect(mailWarning({ CLERQ_REQUIRE_EMAIL_VERIFICATION: "true" })).toContain("no effect");
  });
});
