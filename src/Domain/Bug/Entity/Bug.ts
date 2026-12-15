import { DomainError } from "#src/Domain/Core/Error/DomainError.js";
import { DomainErrorCodes } from "#src/Domain/Core/Error/DomainErrorCodes.js";
import { Email } from "#src/Domain/User/Entity/Email.js";
import type { BugAttachment } from "./BugAttachment.js";
import {
  BUG_COMPONENTS,
  type BugComponentValue,
  isBugComponent,
} from "./BugComponent.js";
import { isReworded } from "./BugIssueBody.js";
import { BugPriority, type BugPriorityValue } from "./BugPriority.js";
import { isBugStatus } from "./BugStatus.js";

export interface BugUserRef {
  id: string;
  name: string;
  email?: string;
}

export class Bug {
  public id!: string;
  public title!: string;
  public description!: string;
  // The title and text first reported, kept when an administrator rewords them
  public originalTitle?: string;
  public originalDescription?: string;
  // Whether they were changed since, the issue footer aside; read from them
  public reworded?: boolean;
  public priority!: BugPriorityValue;
  public category?: string;
  public component?: BugComponentValue;
  public status!: string;
  /**
   * False when the stored status is outside the list (EV-94 V3c, as
   * nameValid for the roles, ADR-0151): the bug is shown as stored and
   * flagged instead of failing the whole list. Set by every read.
   */
  public statusValid?: boolean;
  public githubRepo!: string;
  public gitIssueNumber!: number;
  public githubCreator!: string;
  public githubHtmlUrl!: string;
  public githubAssignee?: string;
  public createdById?: string;
  public reporterEmail?: string;
  /**
   * False when the stored address of a guest reporter is malformed (EV-94
   * V3c, as statusValid): shown as stored and flagged instead of failing the
   * whole list. Set by every read of a bug that has an address.
   */
  public reporterEmailValid?: boolean;
  public updatedById?: string;
  public createdAt!: Date;
  public updatedAt!: Date;
  public createdBy?: BugUserRef;
  public updatedBy?: BugUserRef;
  public attachments?: BugAttachment[];
  public assignedAdmins?: BugUserRef[];

  public constructor(builder: BugBuilder) {
    Object.assign(this, builder);
    this.reworded = isReworded(this);
  }

  public get creatorName(): string {
    return this.createdBy ? this.createdBy.name : "Guest";
  }

  public static builder(): BugBuilder {
    return new BugBuilder();
  }
}

class BugBuilder {
  public id?: string;
  public title!: string;
  public description!: string;
  public originalTitle?: string;
  public originalDescription?: string;
  public priority!: BugPriorityValue;
  public category?: string;
  // Any text until build() refuses one that is not a component
  public component?: string;
  public status!: string;
  public statusValid?: boolean;
  public githubRepo?: string;
  public gitIssueNumber?: number;
  public githubCreator?: string;
  public githubHtmlUrl?: string;
  public githubAssignee?: string;
  public createdById?: string;
  public reporterEmail?: string;
  public reporterEmailValid?: boolean;
  public updatedById?: string;
  public createdAt?: Date;
  public updatedAt?: Date;
  public createdBy?: BugUserRef;
  public updatedBy?: BugUserRef;
  public attachments?: BugAttachment[];
  public assignedAdmins?: BugUserRef[];

  public setId(id?: string) {
    this.id = id;
    return this;
  }
  public setTitle(title: string) {
    this.title = title;
    return this;
  }
  public setDescription(description: string) {
    this.description = description;
    return this;
  }
  public setOriginalTitle(originalTitle?: string) {
    this.originalTitle = originalTitle;
    return this;
  }
  public setOriginalDescription(originalDescription?: string) {
    this.originalDescription = originalDescription;
    return this;
  }
  public setPriority(priority: BugPriorityValue) {
    this.priority = priority;
    return this;
  }
  public setCategory(category?: string) {
    this.category = category;
    return this;
  }
  // Checked by build(): the value may come from a request
  public setComponent(component?: string) {
    this.component = component || undefined;
    return this;
  }
  public setStatus(status: string) {
    this.status = status;
    return this;
  }
  /**
   * The status as the database holds it: kept even outside the list, and
   * flagged, so that one row never fails a list. Writes use setStatus.
   */
  public setStoredStatus(status: string) {
    this.status = status;
    this.statusValid = isBugStatus(status);
    return this;
  }
  public setGithubRepo(githubRepo?: string) {
    this.githubRepo = githubRepo;
    return this;
  }
  public setGitIssueNumber(gitIssueNumber?: number) {
    this.gitIssueNumber = gitIssueNumber;
    return this;
  }
  public setGithubCreator(githubCreator?: string) {
    this.githubCreator = githubCreator;
    return this;
  }
  public setGithubHtmlUrl(githubHtmlUrl?: string) {
    this.githubHtmlUrl = githubHtmlUrl;
    return this;
  }
  public setGithubAssignee(githubAssignee?: string) {
    this.githubAssignee = githubAssignee;
    return this;
  }
  public setCreatedById(createdById?: string) {
    this.createdById = createdById;
    return this;
  }
  public setReporterEmail(reporterEmail?: string) {
    this.reporterEmail = reporterEmail;
    return this;
  }
  /**
   * The address as the database holds it: cleaned when well formed, kept
   * as it is and flagged otherwise, so that one row never fails a list.
   * Writes use setReporterEmail.
   */
  public setStoredReporterEmail(reporterEmail?: string) {
    this.reporterEmail = reporterEmail;
    this.reporterEmailValid = reporterEmail
      ? Email.isValid(reporterEmail)
      : undefined;
    return this;
  }
  public setUpdatedById(updatedById?: string) {
    this.updatedById = updatedById;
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
  public setCreatedBy(createdBy?: BugUserRef) {
    this.createdBy = createdBy;
    return this;
  }
  public setUpdatedBy(updatedBy?: BugUserRef) {
    this.updatedBy = updatedBy;
    return this;
  }
  public setAttachments(attachments?: BugAttachment[]) {
    this.attachments = attachments;
    return this;
  }
  public setAssignedAdmins(assignedAdmins?: BugUserRef[]) {
    this.assignedAdmins = assignedAdmins;
    return this;
  }

  public build(): Bug {
    if (this.title !== undefined && (!this.title || this.title.trim() === "")) {
      throw new DomainError(
        DomainErrorCodes.INVALID_INPUT,
        "Bug title cannot be empty.",
      );
    }
    if (
      this.description !== undefined &&
      (!this.description || this.description.trim() === "")
    ) {
      throw new DomainError(
        DomainErrorCodes.INVALID_INPUT,
        "Bug description cannot be empty.",
      );
    }
    if (this.priority !== undefined) {
      BugPriority.parse(this.priority);
    }
    if (this.component !== undefined && !isBugComponent(this.component)) {
      throw new DomainError(
        DomainErrorCodes.INVALID_INPUT,
        `Bug component must be one of: ${BUG_COMPONENTS.join(", ")}.`,
      );
    }
    // A status outside the list, or a malformed address, is refused (EV-47),
    // except a stored one, read as it is (setStoredStatus,
    // setStoredReporterEmail)
    if (
      this.status !== undefined &&
      this.statusValid === undefined &&
      !isBugStatus(this.status)
    ) {
      throw new DomainError(
        DomainErrorCodes.INVALID_INPUT,
        `Unknown bug status: ${this.status.slice(0, 40)}.`,
      );
    }
    if (this.reporterEmail && this.reporterEmailValid !== false) {
      this.reporterEmail = new Email(this.reporterEmail).getValue();
    }
    return new Bug(this);
  }
}
