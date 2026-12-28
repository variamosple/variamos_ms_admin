/**
 * The footer that VariaMos puts under the text of an approved bug's issue
 * (approvedIssueOf) starts with one of these lines. The GitHub sync copies
 * the whole body, footer included, into the description of the bug.
 */
export const REPORTED_FROM_VARIAMOS = "\n\n---\n*Reported from VariaMos*";
export const REPORTED_BY_A_GUEST = "\n\n---\n*Reported by a guest*";

/** The body of an issue whose bug has no description. */
export const NO_DESCRIPTION = "No description provided.";

// Invisible: the text reads the same, but GitHub no longer finds a mention,
// an address or an HTML tag where it is put
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

// Code is shown as written and GitHub makes nothing of it: it is kept as is
const CODE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g;

const plainRunEnd = (line: string, start: number): number => {
  let end = start + 1;
  while (end < line.length) {
    const ch = line[end];
    if (ch === "[" || ch === "]" || ch === "!") return end;
    end += 1;
  }
  return end;
};

interface LineScanState {
  out: string[];
  stack: number[];
  noCloseParen: boolean;
}

const closeInlineLink = (
  line: string,
  index: number,
  state: LineScanState,
): number | null => {
  if (
    state.stack.length === 0 ||
    line[index + 1] !== "(" ||
    state.noCloseParen
  ) {
    return null;
  }
  const closeParen = line.indexOf(")", index + 2);
  if (closeParen === -1) {
    state.noCloseParen = true;
    return null;
  }
  const openIndex = state.stack.pop();
  if (openIndex !== undefined) {
    state.out[openIndex] = "";
  }
  const target = line.slice(index + 2, closeParen);
  state.out.push(" (", target, ")");
  // A literal `]` inside the link target breaks enclosing brackets.
  if (target.includes("]")) {
    state.stack.length = 0;
  }
  return closeParen + 1;
};

const unwrapInlineLinksInLine = (line: string): string => {
  if (!line.includes("[") || !line.includes("](")) return line;
  const state: LineScanState = { out: [], stack: [], noCloseParen: false };
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    if (ch === "!" && line[i + 1] === "[") {
      state.stack.push(state.out.length);
      state.out.push("![");
      i += 2;
    } else if (ch === "[") {
      state.stack.push(state.out.length);
      state.out.push("[");
      i += 1;
    } else if (ch === "]") {
      const next = closeInlineLink(line, i, state);
      if (next !== null) {
        i = next;
      } else {
        state.stack.length = 0;
        state.out.push("]");
        i += 1;
      }
    } else {
      const end = plainRunEnd(line, i);
      state.out.push(line.slice(i, end));
      i = end;
    }
  }

  return state.out.join("");
};

/**
 * Rewrites inline Markdown links and images (`[text](url)`, `![alt](url)`)
 * into `text (url)` in a single linear pass, including deeply nested links.
 */
const unwrapInlineLinks = (text: string): string =>
  text.split("\n").map(unwrapInlineLinksInLine).join("\n");

/** Neutralizes non-code text in linear time and a single idempotent pass. */
const neutralized = (text: string): string =>
  unwrapInlineLinks(text)
    // A link definition, [name]: address, is shown as text
    .replaceAll(/^( {0,3})\[(?=[^\]\n]+\]:)/gm, String.raw`$1\[`)
    // @name and @org/team: no notification from the project's account
    .replaceAll(/(?<!\w)@(?=\w)/g, `@${ZERO_WIDTH_SPACE}`)
    .replaceAll("://", `:${ZERO_WIDTH_SPACE}//`)
    .replaceAll(
      /(?<![\w.])www\./gi,
      (www) => `${www.slice(0, 3)}${ZERO_WIDTH_SPACE}.`,
    )
    // <a href>, <img src> and the other tags GitHub renders
    .replaceAll(/<(?=[a-zA-Z/!?])/g, `<${ZERO_WIDTH_SPACE}`);

/**
 * The text of a bug as a public issue shows it (EV-145, FEA-20): no mention
 * notifies anyone, no link or remote image is made, no HTML tag is rendered,
 * and the text still reads the same; code is left as written. Applying it
 * again changes nothing.
 */
export const publicTextOf = (text: string): string => {
  let result = "";
  let start = 0;
  for (const code of text.matchAll(CODE)) {
    result += neutralized(text.slice(start, code.index)) + code[0];
    start = code.index + code[0].length;
  }
  return result + neutralized(text.slice(start));
};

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
 * the footer of the issue aside; undefined when no original is kept. The
 * texts are compared as published (publicTextOf), which the sync copies
 * back: a link or a mention alone is not a rewording.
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
    originalDescription !== bug.description &&
    publicTextOf(reportTextOf(originalDescription)) !==
      publicTextOf(reportTextOf(bug.description ?? ""));
  return titleChanged || textChanged;
};
