import type { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugStatusUpdate } from "#src/Domain/Bug/Repository/IBugRepository.js";
import type { BugModel } from "./Bug.js";

/**
 * The fields a write copies onto a saved bug: from its GitHub issue at a
 * synchronization, from an administrator's change of status.
 */

// GitHub leaves out a missing value (undefined) that the database reads back
// as NULL: both mean "none". Compared with !==, every unassigned issue was
// saved again at each pass (9 526 updates of 31 bugs in 5.6 days, 2026-11-25)
const sameValue = (saved: unknown, fromGitHub: unknown): boolean =>
  (saved ?? null) === (fromGitHub ?? null);

/** The fields of a saved bug that GitHub owns. */
type GitHubOwnedField =
  | "title"
  | "description"
  | "status"
  | "priority"
  | "githubCreator"
  | "githubHtmlUrl"
  | "githubAssignee";

/**
 * Copies what GitHub owns onto the saved bug (title, text, status, priority,
 * author, link, assignee, creation date); true when one of them changed.
 */
export function copyGitHubFields(
  dbBug: BugModel,
  bug: Bug,
  statusReadAs: string | undefined,
): boolean {
  let changed = false;
  const copy = <K extends GitHubOwnedField>(key: K, value: BugModel[K]) => {
    if (sameValue(dbBug[key], value)) return;
    dbBug[key] = value;
    changed = true;
  };
  copy("title", bug.title);
  copy("description", bug.description);
  // Computed from a status that changed since: kept until the next pass
  if (statusReadAs === undefined || dbBug.status === statusReadAs) {
    copy("status", bug.status);
  }
  copy("priority", bug.priority);
  copy("githubCreator", bug.githubCreator);
  copy("githubHtmlUrl", bug.githubHtmlUrl);
  // Sequelize leaves out an undefined value: a removed assignee is NULL
  copy("githubAssignee", bug.githubAssignee ?? null);
  if (
    !sameValue(
      dbBug.githubCreatedAt?.toISOString(),
      bug.createdAt?.toISOString(),
    )
  ) {
    dbBug.githubCreatedAt = bug.createdAt;
    changed = true;
  }

  return changed;
}

// The new status, and each corrected field that the update gives
export function applyStatusUpdate(
  dbBug: BugModel,
  update: BugStatusUpdate,
): void {
  dbBug.status = update.status;
  if (update.gitIssueNumber !== undefined) {
    dbBug.gitIssueNumber = update.gitIssueNumber;
  }
  if (update.githubHtmlUrl !== undefined) {
    dbBug.githubHtmlUrl = update.githubHtmlUrl;
  }
  if (update.title !== undefined) dbBug.title = update.title;
  if (update.description !== undefined) {
    dbBug.description = update.description;
  }
  if (update.priority !== undefined) dbBug.priority = update.priority;
  if (update.category !== undefined) dbBug.category = update.category;
  if (update.component !== undefined) dbBug.component = update.component;
  if (update.githubRepo !== undefined) dbBug.githubRepo = update.githubRepo;
  if (update.clearOriginalReport) {
    dbBug.originalTitle = null;
    dbBug.originalDescription = null;
  }
}
