import fs from "node:fs";
import path from "node:path";

import {
  hasSemanticChanges,
  isBreakingSpecDiff,
  type SpecDiffSummary,
} from "./specDiff.js";

export interface TargetAdoptRecord {
  target: string;
  summary: SpecDiffSummary;
  changed: boolean;
  audited?: boolean;
  error?: string;
}

export interface AdoptStatus {
  adoptFailed: boolean;
  breaking: boolean;
  breakingApis: string[];
  changed: boolean;
  changedApis: string[];
  auditedTargets: string[];
  pinOnlyApis: string[];
  errors: Array<{ target: string; message: string }>;
}

/** Neutralize raw HTML tags, backticks, and GitHub @mentions in PR markdown. */
export function sanitizeMarkdownInline(text: string): string {
  return text
    .replaceAll("`", "'")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/(^|[^A-Za-z0-9_])@([A-Za-z0-9-]+)/g, "$1@\\$2")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function renderSection(
  title: string,
  items: readonly string[],
  details?: Record<string, string>,
  detailPrefix?: string,
): string[] {
  if (items.length === 0) return [];
  const lines = [`### ${title}`, ""];
  for (const item of items) {
    const safeItem = sanitizeMarkdownInline(item);
    const detail =
      details && detailPrefix ? details[`${detailPrefix} ${item}`] : undefined;
    lines.push(
      detail
        ? `- \`${safeItem}\` (${sanitizeMarkdownInline(detail)})`
        : `- \`${safeItem}\``,
    );
  }
  lines.push("");
  return lines;
}

export function formatMaintainerReport(
  summary: SpecDiffSummary,
  api?: string,
): string {
  const header = api ? `# OpenAPI adopt report (${api})` : "# OpenAPI adopt report";
  const lines = [header, ""];

  if (!hasSemanticChanges(summary)) {
    lines.push("No semantic OpenAPI surface changes detected.");
    if (summary.pinTextDrift) {
      lines.push(
        "The pinned document still differs from upstream in ways the classifier treats as equivalent (pin spelling catch-up).",
      );
    }
    lines.push("");
    return lines.join("\n");
  }

  if (isBreakingSpecDiff(summary)) {
    lines.push("**Breaking OpenAPI contract changes detected (diagnostic context).**");
    lines.push("");
  }

  lines.push(...renderSection("Operations added", summary.operationsAdded));
  lines.push(...renderSection("Operations removed", summary.operationsRemoved));
  lines.push(
    ...renderSection(
      "Operations modified",
      summary.operationsModified,
      summary.changeDetails,
      "operation",
    ),
  );
  lines.push(
    ...renderSection(
      "Operations extended (additive)",
      summary.operationsExtended,
      summary.changeDetails,
      "operation",
    ),
  );
  lines.push(...renderSection("Operations renamed", summary.operationsRenamed));
  lines.push(...renderSection("Operations moved", summary.operationsMoved));
  lines.push(...renderSection("Schemas added", summary.schemasAdded));
  lines.push(...renderSection("Schemas removed", summary.schemasRemoved));
  lines.push(
    ...renderSection(
      "Schemas modified",
      summary.schemasModified,
      summary.changeDetails,
      "schema",
    ),
  );
  lines.push(
    ...renderSection(
      "Schemas extended (additive)",
      summary.schemasExtended,
      summary.changeDetails,
      "schema",
    ),
  );
  lines.push(...renderSection("Enum values added", summary.enumValuesAdded));
  lines.push(...renderSection("Enum values removed", summary.enumValuesRemoved));

  return `${lines.join("\n").trimEnd()}\n`;
}

export function formatChangelogDraft(summary: SpecDiffSummary): string {
  const lines = ["## Changelog draft", ""];
  if (!hasSemanticChanges(summary)) {
    lines.push("_No public OpenAPI surface changes._");
    lines.push("");
    return lines.join("\n");
  }

  const annotate = (kind: string, name: string): string => {
    const detail = summary.changeDetails[`${kind} ${name}`];
    return detail ? ` (${sanitizeMarkdownInline(detail)})` : "";
  };

  const breaking: string[] = [
    ...summary.operationsRemoved.map((i) => `Remove operation \`${sanitizeMarkdownInline(i)}\``),
    ...summary.operationsRenamed.map((i) => `Rename operation \`${sanitizeMarkdownInline(i)}\``),
    ...summary.operationsModified.map(
      (i) => `Modify operation \`${sanitizeMarkdownInline(i)}\`${annotate("operation", i)}`,
    ),
    ...summary.operationsMoved.map((i) => `Move operation \`${sanitizeMarkdownInline(i)}\``),
    ...summary.schemasRemoved.map((i) => `Remove schema \`${sanitizeMarkdownInline(i)}\``),
    ...summary.schemasModified.map(
      (i) => `Modify schema \`${sanitizeMarkdownInline(i)}\`${annotate("schema", i)}`,
    ),
    ...summary.enumValuesRemoved.map((i) => `Remove enum value \`${sanitizeMarkdownInline(i)}\``),
  ];

  const added: string[] = [
    ...summary.operationsAdded.map((i) => `Add operation \`${sanitizeMarkdownInline(i)}\``),
    ...summary.schemasAdded.map((i) => `Add schema \`${sanitizeMarkdownInline(i)}\``),
    ...summary.enumValuesAdded.map((i) => `Add enum value \`${sanitizeMarkdownInline(i)}\``),
    ...summary.operationsExtended.map(
      (i) => `Extend operation \`${sanitizeMarkdownInline(i)}\`${annotate("operation", i)}`,
    ),
    ...summary.schemasExtended.map(
      (i) => `Extend schema \`${sanitizeMarkdownInline(i)}\`${annotate("schema", i)}`,
    ),
  ];

  if (breaking.length > 0) {
    lines.push("### Breaking", "", ...breaking.map((item) => `- ${item}`), "");
  }
  if (added.length > 0) {
    lines.push("### Added", "", ...added.map((item) => `- ${item}`), "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function writeAdoptReports(
  reportDir: string,
  records: readonly TargetAdoptRecord[],
): { reportPath: string; statusPath: string; status: AdoptStatus } {
  fs.mkdirSync(reportDir, { recursive: true });

  const reportParts: string[] = [];
  const changelogParts: string[] = [];
  const errors: Array<{ target: string; message: string }> = [];
  const breakingApis: string[] = [];
  const changedApis: string[] = [];
  const auditedTargets: string[] = [];
  const pinOnlyApis: string[] = [];

  for (const record of records) {
    if (record.changed) changedApis.push(record.target);
    if (record.audited) auditedTargets.push(record.target);
    if (isBreakingSpecDiff(record.summary)) breakingApis.push(record.target);
    if (record.summary.pinTextDrift) pinOnlyApis.push(record.target);
    if (record.error) {
      errors.push({ target: record.target, message: record.error });
    }
    reportParts.push(formatMaintainerReport(record.summary, record.target));
    if (record.error) {
      const safeError = record.error.slice(0, 4000).replace(/~{4,}/g, "~~~");
      reportParts.push(
        `### Adopt error (${record.target})\n\n~~~~text\n${safeError}\n~~~~\n`,
      );
    }
    changelogParts.push(`## ${record.target}\n\n${formatChangelogDraft(record.summary)}`);
  }

  const status: AdoptStatus = {
    adoptFailed: errors.length > 0,
    breaking: breakingApis.length > 0,
    breakingApis,
    changed: changedApis.length > 0,
    changedApis,
    auditedTargets,
    pinOnlyApis,
    errors,
  };

  const reportPath = path.join(reportDir, "openapi-adopt-report.md");
  const statusPath = path.join(reportDir, "openapi-adopt-status.json");
  const combined = `${reportParts.join("\n").trimEnd()}\n\n${changelogParts.join("\n").trimEnd()}\n`;
  fs.writeFileSync(reportPath, combined, "utf8");
  fs.writeFileSync(statusPath, `${JSON.stringify(status, null, 2)}\n`, "utf8");

  return { reportPath, statusPath, status };
}
