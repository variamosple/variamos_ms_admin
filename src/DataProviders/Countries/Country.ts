import { Model, NUMBER, TEXT } from "sequelize";
import VARIAMOS_ORM, { DB_SCHEMA } from "#src/Infrastructure/VariamosORM.js";

interface CountryAttributes {
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  code3: string;
}

export class CountryModel
  extends Model<CountryAttributes>
  implements CountryAttributes
{
  public code!: string;
  public name!: string;
  public latitude!: number;
  public longitude!: number;
  public code3!: string;
}

CountryModel.init(
  {
    code: {
      type: TEXT,
      primaryKey: true,
      allowNull: false,
    },
    name: {
      type: TEXT,
      allowNull: false,
    },
    latitude: {
      type: NUMBER,
      allowNull: false,
    },
    longitude: {
      type: NUMBER,
      allowNull: false,
    },
    // Required, three capital letters, since migration 0047, as the domain
    // demands (Domain/Countries/Entity/Country.ts)
    code3: {
      type: TEXT,
      allowNull: false,
    },
  },
  {
    tableName: "country",
    sequelize: VARIAMOS_ORM,
    schema: DB_SCHEMA,
    timestamps: false,
  },
);
