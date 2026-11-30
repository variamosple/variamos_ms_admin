/**
 * The footer that VariaMos puts under the text of an approved bug's issue
 * (approvedIssueOf) starts with one of these lines. The GitHub sync copies
 * the whole body, footer included, into the description of the bug.
 */
export const REPORTED_FROM_VARIAMOS = "\n\n---\n*Reported from VariaMos*";
export const REPORTED_BY_A_GUEST = "\n\n---\n*Reported by a guest*";

/** The body of an issue whose bug has no description. */
export const NO_DESCRIPTION = "No description provided.";

/**
 * The text of a bug description or of an issue body, without the footer
 * VariaMos adds: line ends read as \n, outer blanks dropped, and the text
 * put in place of an empty description read as empty.
 */
export const reportTextOf = (body: string): string => {
  const normalized = body.replaceAll("\r\n", "\n");
  const footer = Math.max(
    normalized.lastIndexOf(REPORTED_FROM_VARIAMOS),
    normalized.lastIndexOf(REPORTED_BY_A_GUEST),
  );
  const text = (
    footer === -1 ? normalized : normalized.slice(0, footer)
  ).trim();
  return text === NO_DESCRIPTION ? "" : text;
};

interface ReportTexts {
  title?: string;
  description?: string;
  originalTitle?: string;
  originalDescription?: string;
}

/**
 * Whether the title or the text differ from those first reported (EV-19),
 * the footer of the issue aside; undefined when no original is kept.
 */
export const isReworded = (bug: ReportTexts): boolean | undefined => {
  const { originalTitle, originalDescription } = bug;
  if (originalTitle === undefined && originalDescription === undefined) {
    return undefined;
  }
  const titleChanged =
    originalTitle !== undefined &&
    originalTitle.trim() !== (bug.title ?? "").trim();
  const textChanged =
    originalDescription !== undefined &&
    reportTextOf(originalDescription) !== reportTextOf(bug.description ?? "");
  return titleChanged || textChanged;
};
