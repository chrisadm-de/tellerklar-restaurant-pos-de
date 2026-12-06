import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { allergenSettingsSchema } from "@tellerklar-restaurant/types";
import { allergenSettingsErrorKey } from "./allergen-settings-error.ts";
import { signupErrorKey } from "./signup-error.ts";
import { LOCALES } from "./i18n/locales.ts";

const read = (path: string): Record<string, string> => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("signup uses the stable code even when server wording changes", () => {
  assert.equal(signupErrorKey({ code: "SETUP_TOKEN_REQUIRED", message: "Different server wording" }), "signup.setupTokenInvalid");
});

test("signup supports older servers and translates unknown failures safely", () => {
  assert.equal(signupErrorKey(new Error("A valid setup token is required to set up this server. The server operator can find it in the server console or setup-token file.")), "signup.setupTokenInvalid");
  assert.equal(signupErrorKey(new Error("Sign-up is closed on this server. Ask the restaurant owner to create your account.")), "signup.closedBody");
  assert.equal(signupErrorKey(new Error("An account with this email already exists")), "signup.emailExists");
  for (const error of [null, undefined, "Raw failure", {}, new Error("Internal server detail"), new Error("toString")]) {
    assert.equal(signupErrorKey(error), "signup.failed");
  }
});

test("every signup error key has readable copy in all five languages", () => {
  for (const locale of LOCALES) {
    const dictionary = read(`./i18n/dictionaries/${locale}.json`);
    for (const key of ["signup.setupTokenInvalid", "signup.emailExists", "signup.closedBody", "signup.failed"]) {
      assert.ok(dictionary[key]?.trim(), `${locale}: ${key}`);
      if (locale !== "en") assert.notEqual(dictionary[key], read("./i18n/dictionaries/en.json")[key]);
    }
  }
});

const valid = { enabled: false, expectedVersion: null, reference: "Supplier list", catalog: [{ code: "milk", name: "Milk" }] };
const cases = [
  [{ catalog: [{ code: "Milk", name: "Milk" }] }, "Use a lowercase code starting with a letter (up to 64 letters, numbers, hyphens or underscores)."],
  [{ catalog: [{ code: "x".repeat(65), name: "Milk" }] }, "Use a lowercase code starting with a letter (up to 64 letters, numbers, hyphens or underscores)."],
  [{ catalog: [{ code: "milk", name: " " }] }, "Enter an allergen name between 1 and 120 characters."],
  [{ catalog: [{ code: "milk", name: "x".repeat(121) }] }, "Enter an allergen name between 1 and 120 characters."],
  [{ reference: "x".repeat(2001) }, "Keep the list source within 2,000 characters."],
  [{ catalog: Array.from({ length: 101 }, (_, i) => ({ code: `allergen_${i}`, name: `Allergen ${i}` })) }, "Track no more than 100 allergens."],
  [{ enabled: true, catalog: [] }, "Select at least one allergen before enabling declarations"],
  [{ catalog: [valid.catalog[0], valid.catalog[0]] }, "Allergen codes must be unique"],
] as const;

test("actual schema failures resolve to reviewed messages without weakening validation", () => {
  assert.equal(allergenSettingsSchema.safeParse(valid).success, true);
  for (const [change, expected] of cases) {
    const parsed = allergenSettingsSchema.safeParse({ ...valid, ...change });
    assert.equal(parsed.success, false, expected);
    if (parsed.success) continue;
    const key = allergenSettingsErrorKey(parsed.error.issues[0]);
    assert.equal(key, expected);
    for (const locale of LOCALES.filter(l => l !== "en")) {
      const translated = read(`./i18n/staff/${locale}.json`)[key];
      assert.ok(translated?.trim(), `${locale}: ${key}`);
      assert.notEqual(translated, key);
      assert.doesNotMatch(translated, /\^\[a-z\]|Invalid string|Too (?:small|big)/);
    }
  }
});

test("unknown validation issues get a cataloged fallback instead of library prose", () => {
  const key = allergenSettingsErrorKey({ code: "future_issue", path: [], message: "English library detail" });
  assert.equal(key, allergenSettingsErrorKey());
  for (const locale of LOCALES.filter(l => l !== "en")) assert.ok(read(`./i18n/staff/${locale}.json`)[key]);
});
