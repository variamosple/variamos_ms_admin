import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { BugNote, BugNoteKind } from "../Entity/BugNote.js";

/** A note to write; its kind says who wrote it (FEA-03). */
export interface NewBugNote {
  bugId: string;
  body: string;
  authorId?: string;
  kind: BugNoteKind;
}

/** The notes administrators write on bugs. */
export interface IBugNoteRepository {
  createNote(
    request: RequestModel<NewBugNote>,
  ): Promise<ResponseModel<BugNote>>;
  queryNotes(request: RequestModel<string>): Promise<ResponseModel<BugNote[]>>;
}
