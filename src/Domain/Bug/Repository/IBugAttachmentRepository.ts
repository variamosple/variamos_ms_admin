import type { RequestModel } from "#src/Domain/Core/Entity/RequestModel.js";
import type { ResponseModel } from "#src/Domain/Core/Entity/ResponseModel.js";
import type { BugAttachment } from "../Entity/BugAttachment.js";

/** The files attached to bugs. */
export interface IBugAttachmentRepository {
  updateAttachmentPath(
    request: RequestModel<{ id: number; filePath: string }>,
  ): Promise<ResponseModel<void>>;
  /**
   * Records a file of a bug, refused with INVALID_INPUT when the bug already
   * keeps maxPerBug files: counted under the lock of the bug, so that two
   * files sent at once cannot pass the limit together.
   */
  createAttachment(
    request: RequestModel<{
      filePath: string;
      fileType: string;
      bugId: string;
      maxPerBug: number;
    }>,
  ): Promise<ResponseModel<BugAttachment>>;
  deleteAttachment(request: RequestModel<string>): Promise<ResponseModel<void>>;
  findAttachmentById(
    request: RequestModel<string>,
  ): Promise<ResponseModel<BugAttachment | null>>;
}
