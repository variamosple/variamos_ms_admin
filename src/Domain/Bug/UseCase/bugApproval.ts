import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import {
  BUG_COMPONENT_LABELS,
  type BugComponentValue,
} from "#src/Domain/Bug/Entity/BugComponent.js";
import {
  NO_DESCRIPTION,
  publicTextOf,
  REPORTED_BY_A_GUEST,
  REPORTED_FROM_VARIAMOS,
} from "#src/Domain/Bug/Entity/BugIssueBody.js";
import type { BugPriorityValue } from "#src/Domain/Bug/Entity/BugPriority.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import type { IssueContent } from "#src/Domain/Core/Service/IIssueTrackerService.js";
import { ALLOWED_CATEGORIES } from "./BugQueryUseCase.js";

/** The fields an administrator may correct when approving a bug. */
export interface BugEdits {
  title?: string;
  description?: string;
  priority?: BugPriorityValue;
  category?: string;
  component?: string;
  githubRepo?: string;
}

/** The lines of the audit note: each field the administrator changed. */
export const modifiedFieldsOf = (edits: BugEdits, bug: Bug): string[] => {
  const lines: string[] = [];
  if (edits.title && edits.title !== bug.title) {
    lines.push(`* Title: "${bug.title}" -> "${edits.title}"`);
  }
  if (edits.description && edits.description !== bug.description) {
    lines.push(`* Description: "${bug.description}" -> "${edits.description}"`);
  }
  if (edits.category && edits.category !== bug.category) {
    lines.push(
      `* Category: "${bug.category || "None"}" -> "${edits.category}"`,
    );
  }
  if (edits.priority && edits.priority !== bug.priority) {
    lines.push(
      `* Priority: "${bug.priority || "medium"}" -> "${edits.priority}"`,
    );
  }
  if (edits.component && edits.component !== bug.component) {
    lines.push(
      `* Component: "${bug.component || "None"}" -> "${edits.component}"`,
    );
  }
  if (edits.githubRepo && edits.githubRepo !== bug.githubRepo) {
    lines.push(`* Target repository set to "${edits.githubRepo}"`);
  }
  return lines;
};

/** Writes the given fields on the bug; an empty field keeps its value. */
export const applyEdits = (
  bug: Bug,
  edits: BugEdits,
  component: BugComponentValue | undefined,
): void => {
  if (edits.title) bug.title = edits.title;
  if (edits.description) bug.description = edits.description;
  if (edits.priority) bug.priority = edits.priority;
  if (edits.category) bug.category = edits.category;
  if (component) bug.component = component;
  if (edits.githubRepo) bug.githubRepo = edits.githubRepo;
};

/**
 * The public issue of an approved bug. Who reported and who approved stay
 * in the database and the bug history, never in its text.
 */
export const approvedIssueOf = (
  bug: Bug,
  comment: string | undefined,
): IssueContent => {
  let body = publicTextOf(bug.description || NO_DESCRIPTION);
  body += bug.createdById ? REPORTED_FROM_VARIAMOS : REPORTED_BY_A_GUEST;
  const approvalComment = comment ? ` (Comment: "${comment}")` : "";
  body += `\n*Approved by an administrator${approvalComment}*`;
  if (bug.priority) body += `\n*Priority: ${bug.priority}*`;
  if (bug.category) body += `\n*Category: ${bug.category}*`;
  if (bug.component) {
    body += `\n*Component: ${BUG_COMPONENT_LABELS[bug.component]}*`;
  }
  const kept = (bug.attachments ?? []).filter(
    (attachment) => attachment.filePath && attachment.filePath !== "/purged",
  ).length;
  body += attachmentsNoteOf(kept);
  const labels = ["bug"];
  if (bug.category) labels.push(bug.category.toLowerCase());
  if (bug.priority) labels.push(bug.priority.toLowerCase());
  return { title: bug.title, body, labels };
};

/**
 * The attachments of a public issue: counted, never linked (ADM-N54). They
 * may show a user's screen, and the repositories are public: they are read
 * in VariaMos, by the administrators of the bug reports.
 */
export const attachmentsNoteOf = (count: number): string => {
  if (count === 0) return "";
  const what = count === 1 ? "1 attachment is" : `${count} attachments are`;
  return `\n\n### Attachments\n${what} kept in VariaMos with this bug report, for its administrators.`;
};

/** The audit note of an approval, with the administrator's comment. */
export const approvalNoteOf = (
  modifiedFields: string[],
  comment: string | undefined,
): string => {
  // On one line: a comment cannot add lines that read as changed fields
  // (EV-145, FEA-03)
  const oneLine = comment
    ?.split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  const commentLine = oneLine ? `\n\nAdmin Comment: "${oneLine}"` : "";
  return modifiedFields.length > 0
    ? `[Audit] The administrator modified the following fields:\n${modifiedFields.join("\n")}${commentLine}`
    : `[Audit] The bug was approved and sent to GitHub. The fields were not modified by the administrator.${commentLine}`;
};

/**
 * The audit note of a bug that leaves a status stored outside the list: the
 * old status as stored, in JSON so that a line break in it stays visible.
 */
export const unknownStatusNoteOf = (stored: string, status: string): string =>
  `[Audit] The stored status ${JSON.stringify(stored)} was outside the list; it was set to "${status}".`;

const CORRECTED_FIELDS = [
  "title",
  "description",
  "priority",
  "category",
  "component",
  "githubRepo",
] as const;

// Why the corrected bug is not valid; null when build() accepts it
export const invalidEdit = (data: StatusChange, bug: Bug): string | null => {
  // Corrections go to GitHub with the approval only: on any other change,
  // the next synchronization would put the issue's values back (MET-13),
  // and the issue of a published bug stays in its repository (MET-03)
  const isApproval = bug.status === "pending" && data.status === "open";
  const corrects = CORRECTED_FIELDS.some(
    (field) => data[field] && data[field] !== bug[field],
  );
  if (!isApproval && corrects) {
    return "Title, description, priority, category, component and repository can only be corrected on approval.";
  }
  if (data.category && !ALLOWED_CATEGORIES.includes(data.category)) {
    return `Invalid category selected. Allowed: ${ALLOWED_CATEGORIES.join(", ")}`;
  }
  try {
    Bug.builder()
      .setTitle(data.title ?? bug.title)
      .setDescription(data.description ?? bug.description)
      .setPriority(data.priority !== undefined ? data.priority : bug.priority)
      .setComponent(data.component || bug.component)
      .build();
    return null;
  } catch (error) {
    return errorMessage(error);
  }
};

/** A status change, with the corrections an approval may bring. */
export interface StatusChange {
  id: string;
  status: string;
  comment?: string;
  adminId: string;
  title?: string;
  description?: string;
  priority?: BugPriorityValue;
  category?: string;
  component?: string;
  githubRepo?: string;
}

/** What the life cycle of a bug reads and updates. */
