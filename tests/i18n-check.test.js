"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { checkLocales, formatReport } = require("../scripts/check-i18n");

function createLocaleDirectory(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "i18n-check-"));
  for (const [locale, data] of Object.entries(files)) {
    fs.writeFileSync(
      path.join(directory, `${locale}.json`),
      typeof data === "string" ? data : JSON.stringify(data),
    );
  }
  return directory;
}

test("i18n check passes when all locales have the same keys", (t) => {
  const directory = createLocaleDirectory({
    en: { common: { save: "Save" } },
    ja: { common: { save: "保存" } },
  });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const result = checkLocales(directory);

  assert.equal(result.newMissingCount, 0);
  assert.deepEqual(result.errors, []);
});

test("i18n check flags a key newly missing from one locale", (t) => {
  const baseline = createLocaleDirectory({
    en: { common: { save: "Save" } },
    ja: { common: { save: "保存" } },
  });
  const current = createLocaleDirectory({
    en: { common: { save: "Save", cancel: "Cancel" } },
    ja: { common: { save: "保存" } },
  });
  t.after(() => fs.rmSync(baseline, { recursive: true, force: true }));
  t.after(() => fs.rmSync(current, { recursive: true, force: true }));

  const result = checkLocales(current, baseline);

  assert.equal(result.newMissingCount, 1);
  assert.deepEqual(result.newMissingByLocale.ja, ["common.cancel"]);
});

test("full i18n scan labels existing gaps as missing, not newly missing", (t) => {
  const directory = createLocaleDirectory({
    en: { common: { save: "Save", cancel: "Cancel" } },
    ja: { common: { save: "保存" } },
  });
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const report = formatReport(checkLocales(directory));

  assert.match(report, /Found 1 missing keys/);
  assert.doesNotMatch(report, /Found 1 new missing keys/);
});

test("i18n check reports baseline gaps without treating them as new", (t) => {
  const baseline = createLocaleDirectory({
    en: { common: { save: "Save", cancel: "Cancel" } },
    ja: { common: { save: "保存" } },
  });
  const current = createLocaleDirectory({
    en: { common: { save: "Save", cancel: "Cancel" } },
    ja: { common: { save: "保存" } },
  });
  t.after(() => fs.rmSync(baseline, { recursive: true, force: true }));
  t.after(() => fs.rmSync(current, { recursive: true, force: true }));

  const result = checkLocales(current, baseline);

  assert.equal(result.newMissingCount, 0);
  assert.equal(result.preExistingMissingCount, 1);
  assert.match(formatReport(result), /1 pre-existing missing keys/);
});

test("i18n CLI exits non-zero and prints a report for new gaps", (t) => {
  const baseline = createLocaleDirectory({
    en: { common: { save: "Save" } },
    ja: { common: { save: "保存" } },
  });
  const current = createLocaleDirectory({
    en: { common: { save: "Save", cancel: "Cancel" } },
    ja: { common: { save: "保存" } },
  });
  t.after(() => fs.rmSync(baseline, { recursive: true, force: true }));
  t.after(() => fs.rmSync(current, { recursive: true, force: true }));

  const result = spawnSync(
    process.execPath,
    [
      path.resolve(__dirname, "../scripts/check-i18n.js"),
      "--locales-dir",
      current,
      "--baseline-dir",
      baseline,
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /common\.cancel/);
});
