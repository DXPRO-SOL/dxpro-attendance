#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_LOCALES_DIR = path.resolve(__dirname, "../locales");

function collectLeafKeys(value, prefix = "", keys = new Set()) {
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      collectLeafKeys(child, prefix ? `${prefix}.${key}` : key, keys);
    }
  } else if (prefix) {
    keys.add(prefix);
  }
  return keys;
}

function hasKeyPath(value, keyPath) {
  let current = value;
  for (const segment of keyPath.split(".")) {
    if (
      current === null ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return false;
    }
    current = current[segment];
  }
  return true;
}

function readLocales(localesDir) {
  const errors = [];
  let filenames;
  try {
    filenames = fs
      .readdirSync(localesDir)
      .filter((filename) => filename.endsWith(".json"))
      .sort();
  } catch (error) {
    return {
      localeData: new Map(),
      errors: [`Cannot read locale directory: ${error.message}`],
    };
  }

  if (filenames.length === 0) {
    errors.push("No locale JSON files found.");
  }

  const localeData = new Map();
  for (const filename of filenames) {
    const locale = path.basename(filename, ".json");
    try {
      const data = JSON.parse(
        fs.readFileSync(path.join(localesDir, filename), "utf8"),
      );
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Expected a JSON object at the document root.");
      }
      localeData.set(locale, data);
    } catch (error) {
      errors.push(`${filename}: ${error.message}`);
    }
  }

  return { localeData, errors };
}

function findMissingKeys(localeData) {
  const allKeys = new Set();
  for (const data of localeData.values()) {
    for (const key of collectLeafKeys(data)) allKeys.add(key);
  }

  const missingByLocale = {};
  for (const [locale, data] of localeData) {
    missingByLocale[locale] = [...allKeys]
      .filter((key) => !hasKeyPath(data, key))
      .sort();
  }
  return { allKeys, missingByLocale };
}

function countKeysByLocale(keysByLocale) {
  return Object.values(keysByLocale).reduce(
    (total, keys) => total + keys.length,
    0,
  );
}

function checkLocales(localesDir = DEFAULT_LOCALES_DIR, baselineDir = null) {
  const current = readLocales(localesDir);
  const currentScan = findMissingKeys(current.localeData);
  const errors = [...current.errors];
  let baselineMissingByLocale = {};

  if (baselineDir) {
    const baseline = readLocales(baselineDir);
    errors.push(...baseline.errors.map((error) => `Baseline: ${error}`));
    const baselineScan = findMissingKeys(baseline.localeData);
    baselineMissingByLocale = baselineScan.missingByLocale;
    for (const locale of baseline.localeData.keys()) {
      if (!current.localeData.has(locale)) {
        errors.push(`Locale file was removed: ${locale}.json`);
      }
    }
  }

  const newMissingByLocale = {};
  const preExistingMissingByLocale = {};
  for (const [locale, missing] of Object.entries(currentScan.missingByLocale)) {
    const baselineMissing = new Set(baselineMissingByLocale[locale] || []);
    newMissingByLocale[locale] = missing.filter(
      (key) => !baselineMissing.has(key),
    );
    preExistingMissingByLocale[locale] = missing.filter((key) =>
      baselineMissing.has(key),
    );
  }

  return {
    locales: [...current.localeData.keys()],
    keyCount: currentScan.allKeys.size,
    hasBaseline: Boolean(baselineDir),
    missingByLocale: currentScan.missingByLocale,
    newMissingByLocale,
    preExistingMissingByLocale,
    newMissingCount: countKeysByLocale(newMissingByLocale),
    preExistingMissingCount: countKeysByLocale(preExistingMissingByLocale),
    errors,
  };
}

function escapeMarkdown(value) {
  return String(value).replace(/[\\`|]/g, "\\$&");
}

function formatReport(result) {
  const summary = result.hasBaseline
    ? result.newMissingCount === 0 && result.errors.length === 0
      ? `No new missing keys found across ${result.locales.length} locales.`
      : `Found ${result.newMissingCount} new missing keys across ${result.locales.length} locales.`
    : result.newMissingCount === 0 && result.errors.length === 0
      ? `All ${result.locales.length} locales have the same ${result.keyCount} keys.`
      : `Found ${result.newMissingCount} missing keys across ${result.locales.length} locales.`;
  const lines = ["## i18n translation-key check", "", summary, ""];

  for (const locale of result.locales) {
    const missing = result.missingByLocale[locale] || [];
    const newlyMissing = result.newMissingByLocale[locale] || [];
    lines.push(
      result.hasBaseline
        ? `- **${escapeMarkdown(locale)}**: ${newlyMissing.length} new / ${missing.length} total missing`
        : `- **${escapeMarkdown(locale)}**: ${missing.length} missing`,
    );
  }

  for (const locale of result.locales) {
    const missing = result.newMissingByLocale[locale] || [];
    if (missing.length === 0) continue;
    lines.push(
      "",
      `### ${result.hasBaseline ? "New missing keys" : "Missing keys"} in ${escapeMarkdown(locale)}`,
      "",
    );
    for (const key of missing) lines.push(`- \`${escapeMarkdown(key)}\``);
  }

  if (result.preExistingMissingCount > 0) {
    lines.push(
      "",
      `There are ${result.preExistingMissingCount} pre-existing missing keys; they do not fail this check.`,
    );
  }

  if (result.errors.length > 0) {
    lines.push("", "### Errors", "");
    for (const error of result.errors) lines.push(`- ${escapeMarkdown(error)}`);
  }

  return `${lines.join("\n")}\n`;
}

function parseLocalesDir(args) {
  const optionIndex = args.indexOf("--locales-dir");
  if (optionIndex === -1) return DEFAULT_LOCALES_DIR;
  if (!args[optionIndex + 1]) {
    throw new Error("--locales-dir requires a directory path.");
  }
  return path.resolve(args[optionIndex + 1]);
}

function parseBaselineDir(args) {
  const optionIndex = args.indexOf("--baseline-dir");
  if (optionIndex === -1) return null;
  if (!args[optionIndex + 1]) {
    throw new Error("--baseline-dir requires a directory path.");
  }
  return path.resolve(args[optionIndex + 1]);
}

function main() {
  let localesDir;
  let baselineDir;
  try {
    const args = process.argv.slice(2);
    localesDir = parseLocalesDir(args);
    baselineDir = parseBaselineDir(args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }

  const result = checkLocales(localesDir, baselineDir);
  process.stdout.write(formatReport(result));
  if (result.errors.length > 0 || result.newMissingCount > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { checkLocales, collectLeafKeys, formatReport };
