import { roleListItemOf } from "./RoleListItem.js";

describe("roleListItemOf (EV-94 V3c)", () => {
  it("shows a name the rule accepts as it is", () => {
    expect(roleListItemOf({ id: 4, name: "Student tutor" })).toEqual({
      id: 4,
      name: "Student tutor",
      nameValid: true,
    });
  });

  it.each(["Student_x", "student", "Two  spaces", " Admin", ""])(
    "keeps the stored name %j and flags it, instead of failing",
    (name) => {
      expect(roleListItemOf({ id: 5, name })).toEqual({
        id: 5,
        name,
        nameValid: false,
      });
    },
  );

  it("reads what is missing without making it up", () => {
    expect(roleListItemOf({ name: null })).toEqual({
      id: null,
      name: "",
      nameValid: false,
    });
  });
});
