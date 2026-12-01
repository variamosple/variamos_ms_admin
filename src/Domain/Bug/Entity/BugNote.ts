export interface BugNoteAuthor {
  name: string;
}

/**
 * What a note is (EV-145, FEA-03): a comment someone wrote, or an audit
 * trace the service wrote itself (approval, assignment). Set by the server,
 * never read from the text: a comment may start with anything.
 */
const BUG_NOTE_KINDS = ["comment", "audit"] as const;
export type BugNoteKind = (typeof BUG_NOTE_KINDS)[number];

export class BugNote {
  public id?: number;
  public body!: string;
  public gitCommentId?: number;
  public bugId!: string;
  public authorId!: string;
  public createdAt?: Date;
  public updatedAt?: Date;
  public author?: BugNoteAuthor;
  public kind: BugNoteKind = "comment";

  public constructor(builder: BugNoteBuilder) {
    Object.assign(this, builder);
  }

  public static builder() {
    return new BugNoteBuilder();
  }
}

class BugNoteBuilder {
  public id?: number;
  public body!: string;
  public gitCommentId?: number;
  public bugId!: string;
  public authorId!: string;
  public createdAt?: Date;
  public updatedAt?: Date;
  public author?: BugNoteAuthor;
  public kind: BugNoteKind = "comment";

  public setId(id?: number) {
    this.id = id;
    return this;
  }
  public setBody(body: string) {
    this.body = body;
    return this;
  }
  public setGitCommentId(gitCommentId?: number) {
    this.gitCommentId = gitCommentId;
    return this;
  }
  public setBugId(bugId: string) {
    this.bugId = bugId;
    return this;
  }
  public setAuthorId(authorId: string) {
    this.authorId = authorId;
    return this;
  }
  public setCreatedAt(createdAt?: Date) {
    this.createdAt = createdAt;
    return this;
  }
  public setUpdatedAt(updatedAt?: Date) {
    this.updatedAt = updatedAt;
    return this;
  }
  public setAuthor(author?: BugNoteAuthor) {
    this.author = author;
    return this;
  }
  public setKind(kind: BugNoteKind) {
    this.kind = kind;
    return this;
  }

  public build() {
    return new BugNote(this);
  }
}
