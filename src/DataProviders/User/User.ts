import {
  BOOLEAN,
  DATE,
  Model,
  type NonAttribute,
  TEXT,
  UUIDV4,
} from "sequelize";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";
import { CountryModel } from "../Countries/Country.js";

export interface UserAttributes {
  id?: string;
  user: string;
  name: string;
  email: string;
  countryCode?: string | null;
  password?: string;
  isEnabled?: boolean;
  isDeleted?: boolean;
  createdAt?: Date;
  lastLogin?: Date;
}

export class UserModel extends Model<UserAttributes> implements UserAttributes {
  public id?: string;
  public user!: string;
  public name!: string;
  public email!: string;
  public countryCode?: string | null;
  public password?: string;
  public isEnabled?: boolean;
  public isDeleted?: boolean;
  public createdAt?: Date;
  public lastLogin?: Date;
  // Association, set when a query includes it
  declare public country?: NonAttribute<CountryModel | null>;
}

UserModel.init(
  {
    // text in the database: ids made here are UUIDs, older ones may not be
    id: {
      type: TEXT,
      defaultValue: UUIDV4,
      primaryKey: true,
      allowNull: false,
    },
    user: {
      type: TEXT,
    },
    name: {
      type: TEXT,
    },
    email: {
      type: TEXT,
    },
    countryCode: {
      type: TEXT,
      field: "country_code",
      references: { model: CountryModel, key: "code" },
    },
    password: {
      type: TEXT,
    },
    isEnabled: {
      type: BOOLEAN,
      allowNull: false,
      field: "is_enabled",
    },
    isDeleted: {
      type: BOOLEAN,
      allowNull: false,
      field: "is_deleted",
    },
    createdAt: {
      type: DATE,
      allowNull: false,
      field: "created_at",
    },
    lastLogin: {
      type: DATE,
      field: "last_login",
    },
  },
  {
    tableName: "user",
    sequelize: VARIAMOS_ORM,
    schema: DB_SCHEMA,
    timestamps: false,
  },
);

UserModel.hasOne(CountryModel, {
  foreignKey: "code",
  sourceKey: "countryCode",
  as: "country",
});
