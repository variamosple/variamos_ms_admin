import type { IBugTrackerConfig } from "#src/Domain/Bug/Config/IBugTrackerConfig.js";
import {
  isManagedRepository,
  UNMANAGED_REPOSITORY_MESSAGE,
} from "#src/Domain/Bug/Config/ManagedRepository.js";
import { Bug } from "#src/Domain/Bug/Entity/Bug.js";
import type { BugPriorityValue } from "#src/Domain/Bug/Entity/BugPriority.js";
import { errorMessage } from "#src/Domain/Core/Error/errorMessage.js";
import {
  ALLOWED_FILE_TYPES_LABEL,
  type AllowedFileType,
} from "#src/Domain/Core/File/AllowedFileType.js";
import type { UploadedFile } from "#src/Domain/Core/File/UploadedFile.js";
import { ALLOWED_CATEGORIES } from "./BugQueryUseCase.js";

/** A report as the form sends it. */
export interface BugSubmissionData {
  title: string;
  description: string;
  priority: BugPriorityValue;
  category: string;
  // Optional: the global report form does not send it
  component?: string;
  githubRepo?: string;
  createdById?: string;
  reporterEmail?: string;
  file?: UploadedFile | null;
}

/** Why the submission is refused, in the order the form shows it. */
export const submissionRefusalOf = (
  data: BugSubmissionData,
  fileType: AllowedFileType | null,
  githubConfig: IBugTrackerConfig,
): string | null => {
  if (!data.title || !data.description || !data.category) {
    return "Title, description and category are required.";
  }
  try {
    Bug.builder()
      .setTitle(data.title)
      .setDescription(data.description)
      .setPriority(data.priority)
      .setComponent(data.component)
      // A guest's own address; an account's comes from the account
      .setReporterEmail(data.createdById ? undefined : data.reporterEmail)
      .build();
  } catch (error) {
    return errorMessage(error);
  }
  if (!ALLOWED_CATEGORIES.includes(data.category)) {
    return `Invalid category selected. Allowed: ${ALLOWED_CATEGORIES.join(", ")}`;
  }
  if (data.githubRepo && !isManagedRepository(githubConfig, data.githubRepo)) {
    return UNMANAGED_REPOSITORY_MESSAGE;
  }
  if (data.file && !fileType) {
    return `Unsupported file type. Allowed: ${ALLOWED_FILE_TYPES_LABEL}.`;
  }
  if (!data.createdById && !data.reporterEmail) {
    return "An email address is required for guest bug submissions.";
  }
  return null;
};
