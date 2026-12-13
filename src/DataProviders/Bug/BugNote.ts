import { DATE, INTEGER, Model, type NonAttribute, TEXT, UUID } from "sequelize";
import type { BugNoteKind } from "#src/Domain/Bug/Entity/BugNote.js";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import { UserModel } from "../User/User.js";

export interface BugNoteAttributes {
  id?: number;
  body: string;
  bugId: string;
  authorId?: string;
  kind?: BugNoteKind;
  createdAt?: Date;
}

export class BugNoteModel
  extends Model<BugNoteAttributes>
  implements BugNoteAttributes
{
  public id?: number;
  public body!: string;
  public bugId!: string;
  public authorId?: string;
  public kind?: BugNoteKind;
  public createdAt?: Date;
  // Association (BugAssociations.ts), set when a query includes it
  declare public author?: NonAttribute<UserModel | null>;
}

BugNoteModel.init(
  {
    id: {
      type: INTEGER,
      primaryKey: true,
      autoIncrement: true,
      allowNull: false,
    },
    body: {
      type: TEXT,
      allowNull: false,
    },
    bugId: {
      type: UUID,
      field: "bug_id",
      allowNull: false,
    },
    // text, as the id of the user it references
    authorId: {
      type: TEXT,
      field: "author_id",
      allowNull: true,
      references: { model: UserModel, key: "id" },
    },
    // comment or audit (migration 0036, EV-145 FEA-03)
    kind: {
      type: TEXT,
      allowNull: false,
      defaultValue: "comment",
    },
    createdAt: {
      type: DATE,
      allowNull: false,
      field: "created_at",
    },
  },
  {
    tableName: "bug_notes",
    sequelize: VARIAMOS_ORM,
    schema: DB_SCHEMA,
    timestamps: true,
    updatedAt: false,
    underscored: true,
  },
);
